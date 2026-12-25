#include "flowc.h"
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winhttp.h>
#include <wchar.h>
#else
#include <curl/curl.h>
#endif

typedef struct { char *data; size_t len; } CurlBuf;
#ifndef _WIN32
static size_t curl_write_cb(char *ptr, size_t size, size_t nmemb, void *userdata) {
    CurlBuf *b = userdata; size_t n = size * nmemb; char *nd = xrealloc(b->data, b->len + n + 1); b->data = nd; memcpy(b->data + b->len, ptr, n); b->len += n; b->data[b->len] = 0; return n;
}
int ai_chat(const char *system, const char *user, const char *api_key, char **out_text, char **out_err) {
    *out_text = NULL; *out_err = NULL;
    const char *key = api_key && *api_key ? api_key : getenv("DEEPSEEK_API_KEY");
    if (!key || !*key) { *out_err = xstrdup("未配置 DeepSeek API Key：请在前端 AI 面板填入，或设置环境变量 DEEPSEEK_API_KEY。可复制提示词到网页版使用。"); return 0; }
    cJSON *req = cJSON_CreateObject(); cJSON_AddStringToObject(req, "model", "deepseek-chat"); cJSON_AddBoolToObject(req, "stream", 0);
    cJSON *msgs = cJSON_CreateArray(); cJSON *m1 = cJSON_CreateObject(); cJSON_AddStringToObject(m1, "role", "system"); cJSON_AddStringToObject(m1, "content", system ? system : ""); cJSON_AddItemToArray(msgs, m1);
    cJSON *m2 = cJSON_CreateObject(); cJSON_AddStringToObject(m2, "role", "user"); cJSON_AddStringToObject(m2, "content", user ? user : ""); cJSON_AddItemToArray(msgs, m2); cJSON_AddItemToObject(req, "messages", msgs);
    cJSON_AddNumberToObject(req, "temperature", 0.2);
    char *body = cJSON_PrintUnformatted(req); cJSON_Delete(req);
    CURL *curl = curl_easy_init(); if (!curl) { free(body); *out_err = xstrdup("libcurl 初始化失败"); return 0; }
    CurlBuf resp = {0}; struct curl_slist *hdrs = NULL;
    hdrs = curl_slist_append(hdrs, "Content-Type: application/json");
    char *auth = xasprintf("Authorization: Bearer %s", key); hdrs = curl_slist_append(hdrs, auth); free(auth);
    curl_easy_setopt(curl, CURLOPT_URL, "https://api.deepseek.com/chat/completions");
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, hdrs); curl_easy_setopt(curl, CURLOPT_POSTFIELDS, body);
    curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE, (long)strlen(body)); curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, curl_write_cb); curl_easy_setopt(curl, CURLOPT_WRITEDATA, &resp);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT, 90L); curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 15L); curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
    CURLcode rc = curl_easy_perform(curl); long httpcode = 0; curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &httpcode);
    free(body); curl_slist_free_all(hdrs); curl_easy_cleanup(curl);
    if (rc != CURLE_OK) { *out_err = xasprintf("AI 请求失败（网络）：%s。可复制提示词到 DeepSeek 网页版使用。", curl_easy_strerror(rc)); free(resp.data); return 0; }
    cJSON *rj = resp.data ? cJSON_Parse(resp.data) : NULL; free(resp.data);
    if (!rj) { *out_err = xasprintf("AI 返回不是合法 JSON（HTTP %ld）", httpcode); return 0; }
    cJSON *choices = cJSON_GetObjectItemCaseSensitive(rj, "choices"); cJSON *c0 = cJSON_GetArrayItem(choices, 0); cJSON *msg = cJSON_GetObjectItemCaseSensitive(c0, "message"); cJSON *content = cJSON_GetObjectItemCaseSensitive(msg, "content");
    if (!cJSON_IsString(content)) { cJSON *er = cJSON_GetObjectItemCaseSensitive(rj, "error"); const char *em = er ? cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(er, "message")) : NULL; *out_err = xasprintf("AI 返回错误（HTTP %ld）：%s", httpcode, em ? em : "响应中没有 choices[0].message.content"); cJSON_Delete(rj); return 0; }
    *out_text = xstrdup(content->valuestring); cJSON_Delete(rj); return 1;
}
#else
static wchar_t *win_utf8(const char *s) {
    int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0); if (n <= 0) return NULL;
    wchar_t *w = xmalloc((size_t)n * sizeof(wchar_t)); MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n); return w;
}
static char *win_from_wide(const wchar_t *w) {
    int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL); if (n <= 0) return xstrdup("");
    char *s = xmalloc((size_t)n); WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL); return s;
}
int ai_chat(const char *system, const char *user, const char *api_key, char **out_text, char **out_err) {
    *out_text = NULL; *out_err = NULL;
    const char *key = api_key && *api_key ? api_key : getenv("DEEPSEEK_API_KEY");
    if (!key || !*key) { *out_err = xstrdup("未配置 DeepSeek API Key：请在前端 AI 面板填入，或设置环境变量 DEEPSEEK_API_KEY。可复制提示词到网页版使用。"); return 0; }
    cJSON *reqj = cJSON_CreateObject(); cJSON_AddStringToObject(reqj, "model", "deepseek-chat"); cJSON_AddBoolToObject(reqj, "stream", 0);
    cJSON *msgs = cJSON_CreateArray(); cJSON *m1 = cJSON_CreateObject(); cJSON_AddStringToObject(m1, "role", "system"); cJSON_AddStringToObject(m1, "content", system ? system : ""); cJSON_AddItemToArray(msgs, m1);
    cJSON *m2 = cJSON_CreateObject(); cJSON_AddStringToObject(m2, "role", "user"); cJSON_AddStringToObject(m2, "content", user ? user : ""); cJSON_AddItemToArray(msgs, m2); cJSON_AddItemToObject(reqj, "messages", msgs);
    cJSON_AddNumberToObject(reqj, "temperature", 0.2); char *body = cJSON_PrintUnformatted(reqj); cJSON_Delete(reqj);
    HINTERNET ses = WinHttpOpen(L"FlowC/0.3.3", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!ses) ses = WinHttpOpen(L"FlowC/0.3.3", WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    HINTERNET con = ses ? WinHttpConnect(ses, L"api.deepseek.com", INTERNET_DEFAULT_HTTPS_PORT, 0) : NULL;
    HINTERNET req = con ? WinHttpOpenRequest(con, L"POST", L"/chat/completions", NULL, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, WINHTTP_FLAG_SECURE) : NULL;
    if (req) { WinHttpSetTimeouts(req, 15000, 15000, 90000, 90000); }
    wchar_t *wkey = win_utf8(key); const wchar_t *hp = L"Content-Type: application/json\r\nAuthorization: Bearer "; size_t hl = wcslen(hp) + wcslen(wkey ? wkey : L"") + 3;
    wchar_t *headers = xmalloc(hl * sizeof(wchar_t)); if (wkey) { wcscpy(headers, hp); wcscat(headers, wkey); wcscat(headers, L"\r\n"); } else headers[0] = 0;
    BOOL ok = req ? WinHttpSendRequest(req, headers, (DWORD)-1L, body, (DWORD)strlen(body), (DWORD)strlen(body), 0) : FALSE;
    if (ok) ok = WinHttpReceiveResponse(req, NULL);
    CurlBuf resp = {0}; DWORD avail = 0;
    while (ok && WinHttpQueryDataAvailable(req, &avail) && avail > 0) { char *tmp = xmalloc((size_t)avail + 1); DWORD got = 0; BOOL rd = WinHttpReadData(req, tmp, avail, &got); if (!rd || !got) { free(tmp); break; } tmp[got] = 0; resp.data = xrealloc(resp.data, resp.len + got + 1); memcpy(resp.data + resp.len, tmp, got); resp.len += got; resp.data[resp.len] = 0; free(tmp); }
    DWORD status = 0, slen = sizeof(status); if (req) WinHttpQueryHeaders(req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &status, &slen, WINHTTP_NO_HEADER_INDEX);
    DWORD ecode = ok ? 0 : GetLastError(); if (wkey) free(wkey); free(headers); free(body);
    if (req) WinHttpCloseHandle(req); if (con) WinHttpCloseHandle(con); if (ses) WinHttpCloseHandle(ses);
    if (!ok) { wchar_t msg[256] = L""; FormatMessageW(FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, NULL, ecode, 0, msg, 256, NULL); char *em = win_from_wide(msg); *out_err = xasprintf("AI 请求失败（网络 WinHTTP %lu）：%s。可复制提示词到 DeepSeek 网页版使用。", (unsigned long)ecode, em ? em : "连接失败"); free(em); free(resp.data); return 0; }
    long httpcode = (long)status; cJSON *rj = resp.data ? cJSON_Parse(resp.data) : NULL; free(resp.data);
    if (!rj) { *out_err = xasprintf("AI 返回不是合法 JSON（HTTP %ld）", httpcode); return 0; }
    cJSON *choices = cJSON_GetObjectItemCaseSensitive(rj, "choices"); cJSON *c0 = cJSON_GetArrayItem(choices, 0); cJSON *msgj = cJSON_GetObjectItemCaseSensitive(c0, "message"); cJSON *content = cJSON_GetObjectItemCaseSensitive(msgj, "content");
    if (!cJSON_IsString(content)) { cJSON *er = cJSON_GetObjectItemCaseSensitive(rj, "error"); const char *em = er ? cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(er, "message")) : NULL; *out_err = xasprintf("AI 返回错误（HTTP %ld）：%s", httpcode, em ? em : "响应中没有 choices[0].message.content"); cJSON_Delete(rj); return 0; }
    *out_text = xstrdup(content->valuestring); cJSON_Delete(rj); return 1;
}
#endif
static const char *STYLE_SYSTEM = "你是 FlowC 的节点样式设计师。根据用户提供的库名和函数清单，生成用于流程图画布的自定义节点样式。只输出一个严格 JSON 对象，不要 Markdown 代码围栏，不要解释。格式：{\"nodeStyles\":[{\"match\":\"函数名或*\",\"shape\":\"rectangle|hexagon|trapezoid|circle|diamond|rounded|parallelogram|subprogram\",\"fill\":\"#RRGGBB\",\"stroke\":\"#RRGGBB\",\"icon\":\"一个字符\"}],\"kinds\":[]}。每个函数都给一个 match；颜色必须是 #RRGGBB；保持高对比度与清晰风格。kinds 可为空数组。";
static int valid_color(const char *s) { if (!s || strlen(s) != 7 || s[0] != '#') return 0; for (int i = 1; i < 7; i++) if (!isxdigit((unsigned char)s[i])) return 0; return 1; }
static int valid_shape(const char *s) { const char *ok[] = {"rectangle", "hexagon", "trapezoid", "circle", "diamond", "rounded", "parallelogram", "subprogram", NULL}; for (int i = 0; ok[i]; i++) if (s && !strcmp(s, ok[i])) return 1; return 0; }
int ai_style(const char *body_json, char **out_json, char **out_err) {
    *out_json = NULL; *out_err = NULL; cJSON *b = cJSON_Parse(body_json ? body_json : "{}"); if (!b) { *out_err = xstrdup("请求体不是合法 JSON"); return 0; }
    const char *label = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(b, "label")); cJSON *fns = cJSON_GetObjectItemCaseSensitive(b, "functions"); cJSON *req = cJSON_CreateObject(); cJSON_AddStringToObject(req, "label", label ? label : "custom-lib"); cJSON_AddItemToObject(req, "functions", cJSON_Duplicate(fns ? fns : cJSON_CreateArray(), 1));
    char *user = cJSON_PrintUnformatted(req); cJSON_Delete(req); cJSON *rb = cJSON_Parse(user); free(user);
    cJSON *msg = cJSON_CreateObject(); cJSON_AddStringToObject(msg, "库名", label ? label : "custom-lib"); cJSON_AddItemToObject(msg, "函数清单", rb); char *utext = cJSON_PrintUnformatted(msg); cJSON_Delete(msg);
    char *text = NULL; int ok = ai_chat(STYLE_SYSTEM, utext, NULL, &text, out_err); free(utext); cJSON_Delete(b); if (!ok) return 0;
    /* strip markdown fences if any */
    char *p = text; while (*p == ' ' || *p == '\n' || *p == '\r' || *p == '\t') p++; if (!strncmp(p, "```", 3)) { p += 3; while (*p && *p != '\n') p++; if (*p == '\n') p++; char *e = strstr(p, "```"); if (e) *e = 0; }
    cJSON *o = cJSON_Parse(p); if (!o || !cJSON_IsObject(o)) { *out_err = xstrdup("AI 返回内容不是严格 JSON 对象，请重试"); free(text); cJSON_Delete(o); return 0; }
    cJSON *ns = cJSON_GetObjectItemCaseSensitive(o, "nodeStyles"); cJSON *ks = cJSON_GetObjectItemCaseSensitive(o, "kinds"); int n = cJSON_IsArray(ns) ? cJSON_GetArraySize(ns) : 0; int bad = 0;
    for (int i = 0; i < n; i++) { cJSON *s = cJSON_GetArrayItem(ns, i); const char *shape = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(s, "shape")); const char *fill = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(s, "fill")); const char *stroke = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(s, "stroke")); if (!valid_shape(shape) || !valid_color(fill) || !valid_color(stroke)) bad = 1; }
    if (!cJSON_IsArray(ns) || bad) { *out_err = xstrdup("AI 节点样式未通过 schema 校验（shape 枚举或 #RRGGBB 颜色不合法），请重新生成"); free(text); cJSON_Delete(o); return 0; }
    if (ks && !cJSON_IsArray(ks)) { *out_err = xstrdup("AI 返回的 kinds 不是数组"); free(text); cJSON_Delete(o); return 0; }
    cJSON *out = cJSON_CreateObject(); cJSON_AddBoolToObject(out, "ok", 1); cJSON_AddItemToObject(out, "nodeStyles", cJSON_Duplicate(ns, 1)); cJSON_AddItemToObject(out, "kinds", ks ? cJSON_Duplicate(ks, 1) : cJSON_CreateArray()); cJSON_AddStringToObject(out, "raw", text);
    *out_json = cJSON_PrintUnformatted(out); cJSON_Delete(out); cJSON_Delete(o); free(text); return 1;
}
