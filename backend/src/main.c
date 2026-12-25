#include "flowc.h"
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <sys/stat.h>
#define strcasecmp _stricmp
#define strncasecmp _strnicmp
#define close closesocket
typedef SOCKET flow_socket;
#else
#include <sys/socket.h>
#include <sys/types.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <arpa/inet.h>
#include <signal.h>
#include <unistd.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <strings.h>
typedef int flow_socket;
#define INVALID_SOCKET (-1)
#define SOCKET_ERROR (-1)
#endif

int g_verbose = 0;

/* ===================== small HTTP server ===================== */
typedef struct { flow_socket fd; char *buf; long len, cap; } Conn;

static int send_all(flow_socket fd, const char *data, size_t len) {
    size_t off = 0; while (off < len) { int w = send(fd, data + off, (int)(len - off), 0); if (w <= 0) {
#ifdef _WIN32
        if (WSAGetLastError() == WSAEINTR) continue;
#else
        if (errno == EINTR) continue;
#endif
        return 0; } off += (size_t)w; } return 1;
}
static const char *status_text(int s) { switch (s) { case 200: return "OK"; case 400: return "Bad Request"; case 404: return "Not Found"; case 405: return "Method Not Allowed"; case 413: return "Payload Too Large"; case 500: return "Internal Server Error"; default: return "OK"; } }
static void send_bytes(flow_socket fd, int status, const char *ctype, const char *body, size_t len, const char *extra) {
    char hdr[1024]; int n = snprintf(hdr, sizeof(hdr), "HTTP/1.1 %d %s\r\nContent-Type: %s\r\nContent-Length: %zu\r\nConnection: close\r\nCache-Control: no-store\r\n%s\r\n", status, status_text(status), ctype, len, extra ? extra : "");
    send_all(fd, hdr, (size_t)n); if (len) send_all(fd, body, len);
}
static void send_json_text(flow_socket fd, int status, const char *text) { send_bytes(fd, status, "application/json; charset=utf-8", text ? text : "{}", text ? strlen(text) : 2, NULL); }
static void send_json_obj(flow_socket fd, int status, cJSON *o) { char *s = cJSON_PrintUnformatted(o); send_json_text(fd, status, s); free(s); cJSON_Delete(o); }
static void send_error_msg(flow_socket fd, int status, const char *msg) { cJSON *r = cJSON_CreateObject(); cJSON_AddBoolToObject(r, "ok", 0); cJSON *es = cJSON_CreateArray(); cJSON *e = cJSON_CreateObject(); cJSON_AddStringToObject(e, "msg", msg); cJSON_AddItemToArray(es, e); cJSON_AddItemToObject(r, "errors", es); send_json_obj(fd, status, r); }
static int vec_has_err(ErrList *e) { return e->n - e->warnings > 0; }
static cJSON *errors_array(ErrList *e, int warnings_only) {
    cJSON *arr = cJSON_CreateArray();
    for (int i = 0; i < e->n; i++) { FlowError *fe = &e->items[i]; if (warnings_only && !fe->warning) continue; if (!warnings_only && fe->warning) continue;
        cJSON *o = cJSON_CreateObject(); if (fe->line > 0) cJSON_AddNumberToObject(o, "line", fe->line); if (fe->nodeId) cJSON_AddStringToObject(o, "nodeId", fe->nodeId); cJSON_AddStringToObject(o, "msg", fe->msg); if (fe->warning) cJSON_AddBoolToObject(o, "warning", 1); if (fe->warning && fe->blocking) cJSON_AddBoolToObject(o, "blocking", 1); cJSON_AddItemToArray(arr, o); }
    return arr;
}
static cJSON *fail_from_errs(ErrList *e) { cJSON *r = cJSON_CreateObject(); cJSON_AddBoolToObject(r, "ok", 0); cJSON_AddItemToObject(r, "errors", errors_array(e, 0)); return r; }
static cJSON *add_warnings(cJSON *r, ErrList *e) { if (e->warnings > 0) cJSON_AddItemToObject(r, "warnings", errors_array(e, 1)); return r; }
static int has_blocking_warning(ErrList *e) { for (int i = 0; i < e->n; i++) if (e->items[i].warning && e->items[i].blocking) return 1; return 0; }

static int read_request(flow_socket fd, char **method, char **path, char **body, long *bodylen) {
    long cap = 65536, len = 0; char *buf = xmalloc((size_t)cap + 1); char *he = NULL;
    while (1) {
        if (len + 4096 > cap) { cap *= 2; if (cap > 1024 * 1024) { free(buf); return 0; } buf = xrealloc(buf, (size_t)cap + 1); }
        int r = recv(fd, buf + len, (int)(cap - len), 0); if (r <= 0) break; len += r; buf[len] = 0;
        he = strstr(buf, "\r\n\r\n"); if (he) break;
    }
    if (!he) { free(buf); return 0; }
    size_t hdrlen = (size_t)(he - buf) + 4; long clen = 0; char *cl = strstr(buf, "Content-Length:");
    if (!cl) cl = strstr(buf, "content-length:");
    if (cl && cl < he) clen = strtol(cl + 15, NULL, 10); if (clen < 0) clen = 0; if (clen > 32L * 1024 * 1024) { free(buf); return 0; }
    long have = len - (long)hdrlen; char *b = xmalloc((size_t)clen + 1); long copied = have < clen ? have : clen; if (copied > 0) memcpy(b, buf + hdrlen, (size_t)copied);
    while (copied < clen) { int r = recv(fd, b + copied, (int)(clen - copied), 0); if (r <= 0) break; copied += r; }
    b[copied] = 0; *body = b; *bodylen = copied;
    char *sp1 = strchr(buf, ' '); if (!sp1) { free(buf); return 0; } *sp1 = 0; *method = xstrdup(buf); char *p = sp1 + 1; char *sp2 = strchr(p, ' '); if (sp2) *sp2 = 0; *path = xstrdup(p); free(buf); return 1;
}
static int hexch(int c) { if (c >= '0' && c <= '9') return c - '0'; c = tolower(c); if (c >= 'a' && c <= 'f') return c - 'a' + 10; return -1; }
static char *url_decode(const char *s) { Buf b; buf_init(&b); for (const char *p = s; *p; p++) { if (*p == '%' && hexch((unsigned char)p[1]) >= 0 && hexch((unsigned char)p[2]) >= 0) { buf_putc(&b, (char)(hexch((unsigned char)p[1]) * 16 + hexch((unsigned char)p[2]))); p += 2; } else if (*p == '+') buf_putc(&b, ' '); else buf_putc(&b, *p); } return buf_take(&b); }

/* ===================== sessions ===================== */
typedef struct Session { char id[40]; Program *prog; VM *vm; struct Session *next; } Session;
static Session *g_sessions = NULL; static unsigned long long g_sid_counter = 0; static int g_nsessions = 0;
static Session *find_session(const char *id) { for (Session *s = g_sessions; s; s = s->next) if (!strcmp(s->id, id)) return s; return NULL; }
static void evict_old_sessions(void) {
    while (g_nsessions >= 12) { Session *prev = NULL, *cur = g_sessions; while (cur && cur->next) { prev = cur; cur = cur->next; } if (!cur) break; if (prev) prev->next = NULL; else g_sessions = NULL; vm_destroy(cur->vm); free(cur); g_nsessions--; }
}
static const char *get_sval(cJSON *o, const char *k) { cJSON *x = cJSON_GetObjectItemCaseSensitive(o, k); return cJSON_IsString(x) ? x->valuestring : NULL; }
static cJSON *make_session(const char *code, cJSON *includesReq, const char *stdinText, int *status) {
    *status = 200; ErrList errs; err_init(&errs); Program *p = parse_program(code, &errs);
    if (vec_has_err(&errs)) { cJSON *r = fail_from_errs(&errs); err_free(&errs); return r; }
    if (has_blocking_warning(&errs)) {
        cJSON *r = cJSON_CreateObject(); cJSON_AddBoolToObject(r, "ok", 0); cJSON_AddBoolToObject(r, "blocked", 1);
        cJSON_AddItemToObject(r, "errors", errors_array(&errs, 1)); add_warnings(r, &errs); err_free(&errs); return r;
    }
    for (int i = 0; i < p->nincludes; i++) free(p->includes[i]); p->nincludes = 0;
    if (cJSON_IsArray(includesReq)) { int n = cJSON_GetArraySize(includesReq); for (int i = 0; i < n; i++) { cJSON *x = cJSON_GetArrayItem(includesReq, i); if (cJSON_IsString(x)) add_include(p, x->valuestring); } }
    if (!libs_load_custom_for_program(p, &errs, 0) || vec_has_err(&errs)) { cJSON *r = fail_from_errs(&errs); err_free(&errs); return r; }
    cJSON *graph = graph_from_program(p, &errs);
    if (vec_has_err(&errs)) { cJSON_Delete(graph); cJSON *r = fail_from_errs(&errs); err_free(&errs); return r; }
    if (!vm_compile(p, &errs) || vec_has_err(&errs)) { cJSON_Delete(graph); cJSON *r = fail_from_errs(&errs); err_free(&errs); return r; }
    VM *vm = vm_create(p, &errs);
    if (vec_has_err(&errs) || vm->has_error) { cJSON *r = fail_from_errs(&errs); if (!vec_has_err(&errs)) { cJSON_DeleteItemFromObjectCaseSensitive(r, "errors"); cJSON *es = cJSON_CreateArray(); cJSON *eo = cJSON_CreateObject(); cJSON_AddStringToObject(eo, "msg", vm->err); cJSON_AddItemToArray(es, eo); cJSON_AddItemToObject(r, "errors", es); } cJSON_Delete(graph); vm_destroy(vm); err_free(&errs); return r; }
    vm_set_input(vm, stdinText ? stdinText : "");
    evict_old_sessions(); Session *s = xcalloc(1, sizeof(Session)); snprintf(s->id, sizeof(s->id), "s%llu", ++g_sid_counter); s->prog = p; s->vm = vm; s->next = g_sessions; g_sessions = s; g_nsessions++;
    cJSON *r = cJSON_CreateObject(); cJSON_AddBoolToObject(r, "ok", 1); cJSON_AddStringToObject(r, "sessionId", s->id); cJSON_AddItemToObject(r, "graph", graph); cJSON_AddItemToObject(r, "snapshot", vm_snapshot(vm)); add_warnings(r, &errs); err_free(&errs); return r;
}

/* ===================== API handlers ===================== */
static const char *query_param(const char *query, const char *key, char **out) {
    size_t kl = strlen(key); const char *p = query;
    while (p && *p) { const char *amp = strchr(p, '&'); size_t seglen = amp ? (size_t)(amp - p) : strlen(p); if (seglen > kl && !strncmp(p, key, kl) && p[kl] == '=') { char *raw = xstrndup(p + kl + 1, seglen - kl - 1); *out = url_decode(raw); free(raw); return *out; } p = amp ? amp + 1 : NULL; }
    return NULL;
}
static void handle_api(flow_socket fd, const char *method, const char *rawpath, cJSON *req, int hasReq) {
    char *pathcopy = xstrdup(rawpath); char *q = strchr(pathcopy, '?'); char *query = NULL; if (q) { *q = 0; query = q + 1; }
    const char *path = pathcopy;
	if (!strcmp(path, "/api/health") && !strcmp(method, "GET")) { cJSON *r = cJSON_CreateObject(); cJSON_AddBoolToObject(r, "ok", 1); cJSON_AddStringToObject(r, "name", "FlowC"); cJSON_AddStringToObject(r, "version", "0.3.3"); send_json_obj(fd, 200, r); goto out; }
    if (!strcmp(path, "/api/libs") && !strcmp(method, "GET")) { char *js = libs_list_json(); cJSON *r = cJSON_Parse(js); free(js); cJSON_AddBoolToObject(r, "ok", 1); send_json_obj(fd, 200, r); goto out; }
    if (!strcmp(path, "/api/libs/export") && !strcmp(method, "GET")) { char *name = NULL; query_param(query ? query : "", "name", &name); char *raw = name ? libs_get_json(name) : NULL; if (!raw) { send_error_msg(fd, 404, "找不到自定义库（name 参数缺失或库不存在）"); } else { char extra[512]; snprintf(extra, sizeof(extra), "Content-Disposition: attachment; filename=\"%s.lib.json\"\r\n", name); send_bytes(fd, 200, "application/json; charset=utf-8", raw, strlen(raw), extra); free(raw); } free(name); goto out; }
    if (!hasReq || !cJSON_IsObject(req)) { if (!strcmp(path, "/api/libs") || !strcmp(path, "/api/health")) { send_error_msg(fd, 400, "请求体需要是 JSON 对象"); goto out; } }
    if (!strcmp(path, "/api/libs/import") || !strcmp(path, "/api/libs/save")) {
        if (strcmp(method, "POST")) { send_error_msg(fd, 405, "仅支持 POST"); goto out; }
        cJSON *lib = cJSON_GetObjectItemCaseSensitive(req, "lib"); if (!lib) lib = req; char *js = cJSON_PrintUnformatted(lib); ErrList errs; err_init(&errs); char *name = NULL; int ok = libs_import_json(js, &name, &errs, 1); free(js);
        if (!ok) { cJSON *r = fail_from_errs(&errs); send_json_obj(fd, 200, r); }
        else { cJSON *r = cJSON_CreateObject(); cJSON_AddBoolToObject(r, "ok", 1); cJSON_AddStringToObject(r, "name", name); send_json_obj(fd, 200, r); }
        free(name); err_free(&errs); goto out;
    }
    if (!strcmp(path, "/api/libs/delete")) {
        const char *name = get_sval(req, "name"); ErrList errs; err_init(&errs); int ok = name && libs_delete(name, &errs);
        if (!ok) { if (!name) err_add(&errs, 0, NULL, "缺少 name"); cJSON *r = fail_from_errs(&errs); send_json_obj(fd, 200, r); } else { cJSON *r = cJSON_CreateObject(); cJSON_AddBoolToObject(r, "ok", 1); send_json_obj(fd, 200, r); }
        err_free(&errs); goto out;
    }
    if (!strcmp(path, "/api/ai")) {
        const char *system = get_sval(req, "system"); const char *user = get_sval(req, "user"); const char *apiKey = get_sval(req, "apiKey"); char *text = NULL, *err = NULL;
        if (!user) { send_error_msg(fd, 200, "缺少 user 提示词"); goto out; }
        if (ai_chat(system ? system : "", user, apiKey, &text, &err)) { cJSON *r = cJSON_CreateObject(); cJSON_AddBoolToObject(r, "ok", 1); cJSON_AddStringToObject(r, "text", text); send_json_obj(fd, 200, r); }
        else { send_error_msg(fd, 200, err ? err : "AI 调用失败"); }
        free(text); free(err); goto out;
    }
    if (!strcmp(path, "/api/ai/style")) {
        char *js = cJSON_PrintUnformatted(req); char *out = NULL, *err = NULL; int ok = ai_style(js, &out, &err); free(js);
        if (ok) send_json_text(fd, 200, out); else send_error_msg(fd, 200, err ? err : "AI 样式生成失败"); free(out); free(err); goto out;
    }
    if (!strcmp(path, "/api/from-code")) {
        const char *code = get_sval(req, "code"); if (!code) { send_error_msg(fd, 200, "缺少 code"); goto out; }
        ErrList errs; err_init(&errs); Program *p = parse_program(code, &errs);
        if (!vec_has_err(&errs)) libs_load_custom_for_program(p, &errs, 0);
        if (vec_has_err(&errs)) { cJSON *r = fail_from_errs(&errs); send_json_obj(fd, 200, r); err_free(&errs); goto out; }
        cJSON *g = graph_from_program(p, &errs); cJSON *r = cJSON_CreateObject(); cJSON_AddBoolToObject(r, "ok", 1); cJSON_AddItemToObject(r, "graph", g); add_warnings(r, &errs); send_json_obj(fd, 200, r); err_free(&errs); goto out;
    }
    if (!strcmp(path, "/api/to-code") || !strcmp(path, "/api/validate")) {
        cJSON *g = cJSON_GetObjectItemCaseSensitive(req, "graph"); if (!g) { send_error_msg(fd, 200, "缺少 graph"); goto out; }
        ErrList errs; err_init(&errs); char *code = NULL; cJSON *ignored = NULL; int ok = graph_to_code(g, &code, &errs, &ignored);
        cJSON *r = cJSON_CreateObject(); cJSON_AddBoolToObject(r, "ok", ok ? 1 : 0); if (!strcmp(path, "/api/to-code") && ok) cJSON_AddStringToObject(r, "code", code);
        cJSON *igf = ignored ? cJSON_GetObjectItemCaseSensitive(ignored, "functions") : NULL;
        if (ok && cJSON_IsArray(igf) && cJSON_GetArraySize(igf) > 0) cJSON_AddItemToObject(r, "ignoredGraph", ignored); else cJSON_Delete(ignored);
        cJSON_AddItemToObject(r, "errors", errors_array(&errs, !ok ? 0 : 1)); send_json_obj(fd, 200, r); free(code); err_free(&errs); goto out;
    }
    if (!strcmp(path, "/api/session") && !strcmp(method, "POST")) {
        const char *code = get_sval(req, "code"); if (!code) { send_error_msg(fd, 200, "缺少 code"); goto out; }
        int status; cJSON *r = make_session(code, cJSON_GetObjectItemCaseSensitive(req, "includes"), get_sval(req, "stdin"), &status); send_json_obj(fd, status, r); goto out;
    }
    if (!strncmp(path, "/api/session/", 13)) {
        const char *rest = path + 13; const char *slash = strchr(rest, '/'); if (!slash) { send_error_msg(fd, 404, "未知会话接口"); goto out; }
        char *sid = xstrndup(rest, (size_t)(slash - rest)); const char *action = slash + 1; Session *s = find_session(sid); free(sid);
        if (!s) { send_error_msg(fd, 404, "会话不存在或已过期，请重新运行/创建会话"); goto out; }
        VM *vm = s->vm;
        if (!strcmp(action, "state") && !strcmp(method, "GET")) { cJSON *snap = vm_snapshot(vm); cJSON_AddBoolToObject(snap, "ok", 1); send_json_obj(fd, 200, snap); goto out; }
        if (!strcmp(method, "POST")) {
            if (!strcmp(action, "input")) { const char *text = get_sval(req, "text"); if (!text) text = ""; cJSON *clear = cJSON_GetObjectItemCaseSensitive(req, "clear"); if (cJSON_IsTrue(clear)) vm_set_input(vm, ""); vm_append_input(vm, text); cJSON *snap = vm_snapshot(vm); cJSON_AddBoolToObject(snap, "ok", 1); cJSON_AddBoolToObject(snap, "appended", 1); send_json_obj(fd, 200, snap); goto out; }
            if (!strcmp(action, "step")) { const char *mode = get_sval(req, "mode"); if (!mode) mode = "in"; if (!strcmp(mode, "over")) vm_step_over(vm); else if (!strcmp(mode, "out")) vm_step_out(vm); else vm_step(vm); cJSON *snap = vm_snapshot(vm); cJSON_AddBoolToObject(snap, "ok", 1); send_json_obj(fd, 200, snap); goto out; }
            if (!strcmp(action, "run")) { vm_run(vm); cJSON *snap = vm_snapshot(vm); cJSON_AddBoolToObject(snap, "ok", 1); send_json_obj(fd, 200, snap); goto out; }
            if (!strcmp(action, "back")) { if (vm->steps > 0) vm_rewind(vm, vm->steps - 1); cJSON *snap = vm_snapshot(vm); cJSON_AddBoolToObject(snap, "ok", 1); send_json_obj(fd, 200, snap); goto out; }
            if (!strcmp(action, "reset")) { vm_reset(vm); cJSON *snap = vm_snapshot(vm); cJSON_AddBoolToObject(snap, "ok", 1); send_json_obj(fd, 200, snap); goto out; }
            if (!strcmp(action, "rewind")) { cJSON *to = cJSON_GetObjectItemCaseSensitive(req, "step"); if (cJSON_IsNumber(to)) vm_rewind(vm, (uint64_t)to->valuedouble); cJSON *snap = vm_snapshot(vm); cJSON_AddBoolToObject(snap, "ok", 1); send_json_obj(fd, 200, snap); goto out; }
        }
        send_error_msg(fd, 404, "未知会话动作"); goto out;
    }
    send_error_msg(fd, 404, "未知 API 路径");
out:
    free(pathcopy);
}

/* ===================== static files ===================== */
static const char *mime_for(const char *path) {
    const char *e = strrchr(path, '.'); if (!e) return "application/octet-stream";
    if (!strcasecmp(e, ".html")) return "text/html; charset=utf-8"; if (!strcasecmp(e, ".js") || !strcasecmp(e, ".mjs")) return "application/javascript; charset=utf-8"; if (!strcasecmp(e, ".css")) return "text/css; charset=utf-8"; if (!strcasecmp(e, ".json")) return "application/json; charset=utf-8"; if (!strcasecmp(e, ".svg")) return "image/svg+xml"; if (!strcasecmp(e, ".png")) return "image/png"; if (!strcasecmp(e, ".webp")) return "image/webp"; if (!strcasecmp(e, ".ico")) return "image/x-icon"; if (!strcasecmp(e, ".woff2")) return "font/woff2"; if (!strcasecmp(e, ".map")) return "application/json"; return "application/octet-stream";
}
static int serve_static(flow_socket fd, const char *rawpath) {
    char *dec = url_decode(rawpath); if (strstr(dec, "..") || strchr(dec, '\\')) { free(dec); send_error_msg(fd, 404, "Not found"); return 0; }
    char *p = dec; char *rel = xasprintf("frontend/dist%s%s", (!strcmp(p, "/") ? "/index.html" : p), ""); free(dec);
    struct stat st; if (stat(rel, &st) != 0 || !S_ISREG(st.st_mode)) {
        free(rel); if (!strchr(rawpath, '.')) { rel = xstrdup("frontend/dist/index.html"); if (stat(rel, &st) != 0) { free(rel); send_error_msg(fd, 404, "FlowC 前端尚未构建：请先在 frontend 目录运行 npm install && npm run build，然后刷新。"); return 0; } } else { send_error_msg(fd, 404, "Not found"); return 0; }
    }
    FILE *f = fopen(rel, "rb"); if (!f) { free(rel); send_error_msg(fd, 500, "无法打开静态文件"); return 0; }
    long n = (long)st.st_size; char *data = xmalloc((size_t)n + 1); size_t got = fread(data, 1, (size_t)n, f); fclose(f); send_bytes(fd, 200, mime_for(rel), data, got, NULL); free(data); free(rel); return 1;
}

int http_server(int port) {
    flow_socket ls;
#ifdef _WIN32
    WSADATA wsa; if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) { fprintf(stderr, "WSAStartup failed\n"); return 1; }
    ls = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP); if (ls == INVALID_SOCKET) { fprintf(stderr, "socket failed: %d\n", WSAGetLastError()); WSACleanup(); return 1; }
#else
    signal(SIGPIPE, SIG_IGN); ls = socket(AF_INET, SOCK_STREAM, 0); if (ls < 0) { perror("socket"); return 1; }
#endif
    int one = 1; setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, (const char *)&one, sizeof(one));
    struct sockaddr_in addr; memset(&addr, 0, sizeof(addr)); addr.sin_family = AF_INET; addr.sin_addr.s_addr = htonl(INADDR_ANY); addr.sin_port = htons((uint16_t)port);
    if (bind(ls, (struct sockaddr *)&addr, sizeof(addr))
#ifdef _WIN32
        == SOCKET_ERROR
#else
        < 0
#endif
    ) { perror("bind"); close(ls);
#ifdef _WIN32
        WSACleanup();
#endif
        return 1; }
    if (listen(ls, 32) == SOCKET_ERROR) { perror("listen"); close(ls);
#ifdef _WIN32
        WSACleanup();
#endif
        return 1; }
    fprintf(stderr, "FlowC server listening on http://localhost:%d  (static: frontend/dist)\n", port); fflush(stderr);
    for (;;) {
        flow_socket fd = accept(ls, NULL, NULL); if (fd == INVALID_SOCKET) {
#ifdef _WIN32
            if (WSAGetLastError() == WSAEINTR) continue;
#else
            if (errno == EINTR) continue;
#endif
            perror("accept"); continue;
        }
        setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, (const char *)&one, sizeof(one));
        char *method = NULL, *path = NULL, *body = NULL; long blen = 0;
        if (!read_request(fd, &method, &path, &body, &blen)) { close(fd); continue; }
        if (!strncmp(path, "/api/", 5)) {
            cJSON *req = NULL; int hasReq = 0; if (body && blen > 0) { req = cJSON_Parse(body); if (req) hasReq = 1; }
            if (body && blen > 0 && !req) send_error_msg(fd, 400, "请求体不是合法 JSON");
            else handle_api(fd, method, path, req, hasReq);
            cJSON_Delete(req);
        } else if (!strcmp(method, "GET")) { serve_static(fd, path); }
        else send_error_msg(fd, 405, "Method Not Allowed");
        free(method); free(path); free(body); close(fd);
    }
    return 0;
}

int main(int argc, char **argv) {
    int port = 8080;
    if (argc > 1) port = atoi(argv[1]);
    if (port <= 0 || port > 65535) { fprintf(stderr, "usage: ./flowc [port]\n"); return 2; }
    if (getenv("FLOWC_VERBOSE")) g_verbose = 1;
    return http_server(port);
}
