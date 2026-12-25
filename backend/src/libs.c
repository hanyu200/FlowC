#include "flowc.h"
#include <sys/stat.h>
#include <dirent.h>
#include <unistd.h>
#ifdef _WIN32
#include <direct.h>
#define flowc_mkdir(path) _mkdir(path)
#else
#define flowc_mkdir(path) mkdir(path, 0755)
#endif

#define CUSTOM_DIR "backend/libs/custom"
#define BUILTIN_DIR "backend/libs/builtin"

static int valid_lib_name(const char *n) {
    if (!n || !*n) return 0; if (!(isalpha((unsigned char)n[0]) || n[0] == '_')) return 0;
    for (const char *p = n; *p; p++) if (!(isalnum((unsigned char)*p) || *p == '_' || *p == '-')) return 0;
    return strlen(n) < 80;
}
static int is_builtin_lib(const char *name) { return !strcmp(name, "stdio.h") || !strcmp(name, "stdlib.h") || !strcmp(name, "string.h") || !strcmp(name, "ctype.h") || !strcmp(name, "math.h"); }
static char *read_file_all(const char *path, long *len_out) {
    FILE *f = fopen(path, "rb"); if (!f) return NULL; fseek(f, 0, SEEK_END); long n = ftell(f); fseek(f, 0, SEEK_SET); if (n < 0) { fclose(f); return NULL; }
    char *buf = xmalloc((size_t)n + 1); size_t got = fread(buf, 1, (size_t)n, f); fclose(f); buf[got] = 0; if (len_out) *len_out = (long)got; return buf;
}
static int write_file_all(const char *path, const char *data) { FILE *f = fopen(path, "wb"); if (!f) return 0; size_t n = strlen(data); size_t w = fwrite(data, 1, n, f); fclose(f); return w == n; }
static char *custom_path(const char *name) { return xasprintf("%s/%s.json", CUSTOM_DIR, name); }
static char *load_custom_raw(const char *name) { if (!valid_lib_name(name)) return NULL; char *p = custom_path(name); char *s = read_file_all(p, NULL); free(p); return s; }
static cJSON *builtin_list_json(void) {
    cJSON *arr = cJSON_CreateArray();
    const char *names[] = {"stdio.h", "stdlib.h", "string.h", "ctype.h", "math.h"};
    for (int k = 0; k < 5; k++) {
        cJSON *o = cJSON_CreateObject(); cJSON_AddStringToObject(o, "name", names[k]); cJSON_AddStringToObject(o, "label", names[k]); cJSON_AddStringToObject(o, "header", names[k]); cJSON_AddBoolToObject(o, "builtin", 1);
        cJSON *fns = cJSON_CreateArray();
        for (int i = 0; i < NBUILTINS; i++) if (!strcmp(BUILTINS[i].lib, names[k])) { cJSON *f = cJSON_CreateObject(); cJSON_AddStringToObject(f, "name", BUILTINS[i].name); cJSON_AddStringToObject(f, "ret", BUILTINS[i].ret); cJSON_AddStringToObject(f, "params", BUILTINS[i].params); cJSON_AddBoolToObject(f, "variadic", BUILTINS[i].variadic); cJSON_AddBoolToObject(f, "builtin", 1); cJSON_AddItemToArray(fns, f); }
        cJSON_AddItemToObject(o, "functions", fns); cJSON_AddItemToArray(arr, o);
    }
    return arr;
}
char *libs_list_json(void) {
    cJSON *root = cJSON_CreateObject(); cJSON_AddItemToObject(root, "builtin", builtin_list_json());
    cJSON *custom = cJSON_CreateArray(); DIR *d = opendir(CUSTOM_DIR);
    if (d) { struct dirent *e; while ((e = readdir(d))) { size_t n = strlen(e->d_name); if (n > 5 && !strcmp(e->d_name + n - 5, ".json")) { char *p = xasprintf("%s/%s", CUSTOM_DIR, e->d_name); char *raw = read_file_all(p, NULL); free(p); if (raw) { cJSON *o = cJSON_Parse(raw); free(raw); if (o && cJSON_IsObject(o)) { cJSON_AddBoolToObject(o, "builtin", 0); cJSON_AddItemToArray(custom, o); } else cJSON_Delete(o); } } } closedir(d); }
    cJSON_AddItemToObject(root, "custom", custom);
    char *out = cJSON_PrintUnformatted(root); cJSON_Delete(root); return out;
}
static int color_ok(const char *s) { if (!s || strlen(s) != 7 || s[0] != '#') return 0; for (int i = 1; i < 7; i++) if (!isxdigit((unsigned char)s[i])) return 0; return 1; }
static int shape_ok(const char *s) { const char *ok[] = {"rectangle", "hexagon", "trapezoid", "circle", "diamond", "rounded", "parallelogram", "subprogram", NULL}; for (int i = 0; ok[i]; i++) if (!strcmp(s, ok[i])) return 1; return 0; }
int libs_import_json(const char *json, char **out_name, ErrList *errs, int from_editor) {
    (void)from_editor; *out_name = NULL; cJSON *root = cJSON_Parse(json); if (!root || !cJSON_IsObject(root)) { err_add(errs, 0, NULL, "库文件不是合法 JSON 对象"); cJSON_Delete(root); return 0; }
    const char *name = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(root, "name"));
    if (!valid_lib_name(name)) { err_add(errs, 0, NULL, "库 name 非法（只允许字母/数字/下划线/连字符，且不能以数字开头）"); cJSON_Delete(root); return 0; }
    if (is_builtin_lib(name)) { err_add(errs, 0, NULL, "自定义库不能与内置库重名：%s", name); cJSON_Delete(root); return 0; }
    cJSON *fns = cJSON_GetObjectItemCaseSensitive(root, "functions"); if (!cJSON_IsArray(fns)) { err_add(errs, 0, NULL, "库文件缺少 functions 数组"); cJSON_Delete(root); return 0; }
    if (!cJSON_GetObjectItemCaseSensitive(root, "label")) cJSON_AddStringToObject(root, "label", name);
    if (!cJSON_GetObjectItemCaseSensitive(root, "header")) { char *h = xasprintf("%s.h", name); cJSON_AddStringToObject(root, "header", h); free(h); }
    if (!cJSON_GetObjectItemCaseSensitive(root, "nodeStyles")) cJSON_AddItemToObject(root, "nodeStyles", cJSON_CreateArray());
    if (!cJSON_GetObjectItemCaseSensitive(root, "kinds")) cJSON_AddItemToObject(root, "kinds", cJSON_CreateArray());
    /* validate functions */
    cJSON *existing_other = NULL; int nf = cJSON_GetArraySize(fns);
    for (int i = 0; i < nf; i++) {
        cJSON *fo = cJSON_GetArrayItem(fns, i); if (!cJSON_IsObject(fo)) { err_add(errs, 0, NULL, "functions[%d] 不是对象", i); cJSON_Delete(root); return 0; }
        const char *fname = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(fo, "name")); const char *code = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(fo, "code")); const char *ret = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(fo, "ret"));
        if (!fname || !*fname) { err_add(errs, 0, NULL, "functions[%d] 缺少 name", i); cJSON_Delete(root); return 0; }
        if (!ret || !*ret) { err_add(errs, 0, NULL, "函数 %s 缺少 ret 返回类型", fname); cJSON_Delete(root); return 0; }
        if (!code || !*code) { err_add(errs, 0, NULL, "函数 %s 缺少 code（C 函数定义）", fname); cJSON_Delete(root); return 0; }
        for (int j = 0; j < i; j++) { cJSON *prev = cJSON_GetArrayItem(fns, j); const char *pn = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(prev, "name")); if (pn && !strcmp(pn, fname)) { err_add(errs, 0, NULL, "库内函数重名：%s", fname); cJSON_Delete(root); return 0; } }
        const BuiltinInfo *bi = builtin_find(fname); if (bi) { err_add(errs, 0, NULL, "自定义库函数 %s 与内置函数重名", fname); cJSON_Delete(root); return 0; }
        ErrList perr; err_init(&perr); Program *lp = parse_program(code, &perr);
        if (perr.n - perr.warnings > 0) { for (int k = 0; k < perr.n; k++) if (!perr.items[k].warning) err_add(errs, perr.items[k].line, NULL, "库函数 %s 的 C 代码解析失败：%s", fname, perr.items[k].msg); err_free(&perr); cJSON_Delete(root); return 0; }
        err_free(&perr);
        Func *lf = program_find_func(lp, fname); if (!lf || !lf->is_definition) { err_add(errs, 0, NULL, "函数 %s 的 code 中没有定义该函数", fname); cJSON_Delete(root); return 0; }
        /* optional params normalization: JSON params may be array or string */
        cJSON *ps = cJSON_GetObjectItemCaseSensitive(fo, "params"); if (!ps) { cJSON *pa = cJSON_CreateArray(); for (int k = 0; k < lf->nparams; k++) { char *d = type_decl(lf->params[k]->type, lf->params[k]->name); cJSON_AddItemToArray(pa, cJSON_CreateString(d)); free(d); } cJSON_AddItemToObject(fo, "params", pa); }
    }
    /* conflicts with other custom libraries */
    char *self_raw_old = load_custom_raw(name);
    DIR *d = opendir(CUSTOM_DIR);
    if (d) { struct dirent *e; while ((e = readdir(d))) { size_t n = strlen(e->d_name); if (n <= 5 || strcmp(e->d_name + n - 5, ".json")) continue; char *otherName = xstrndup(e->d_name, n - 5); if (!strcmp(otherName, name)) { free(otherName); continue; } char *raw = load_custom_raw(otherName); free(otherName); if (!raw) continue; cJSON *oo = cJSON_Parse(raw); free(raw); if (oo) { cJSON *ofs = cJSON_GetObjectItemCaseSensitive(oo, "functions"); int on = cJSON_IsArray(ofs) ? cJSON_GetArraySize(ofs) : 0; for (int i = 0; i < nf; i++) { cJSON *fo = cJSON_GetArrayItem(fns, i); const char *fn = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(fo, "name")); for (int j = 0; j < on; j++) { const char *ofn = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(cJSON_GetArrayItem(ofs, j), "name")); if (fn && ofn && !strcmp(fn, ofn)) { err_add(errs, 0, NULL, "自定义库函数 %s 与已导入库 %s 重名", fn, cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(oo, "name"))); existing_other = oo; break; } } if (existing_other) break; } if (!existing_other) cJSON_Delete(oo); } if (existing_other) break; } closedir(d); }
    if (existing_other) { cJSON_Delete(existing_other); free(self_raw_old); cJSON_Delete(root); return 0; }
    /* nodeStyles & kinds schema */
    cJSON *ns = cJSON_GetObjectItemCaseSensitive(root, "nodeStyles"); int nns = cJSON_IsArray(ns) ? cJSON_GetArraySize(ns) : 0;
    for (int i = 0; i < nns; i++) { cJSON *s = cJSON_GetArrayItem(ns, i); if (!cJSON_IsObject(s)) continue; const char *match = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(s, "match")); const char *shape = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(s, "shape")); const char *fill = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(s, "fill")); const char *stroke = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(s, "stroke"));
        if (!match || !*match) { err_add(errs, 0, NULL, "nodeStyles[%d] 缺少 match", i); cJSON_Delete(root); return 0; } if (shape && !shape_ok(shape)) { err_add(errs, 0, NULL, "nodeStyles[%d].shape='%s' 不在允许枚举内", i, shape); cJSON_Delete(root); return 0; } if (fill && !color_ok(fill)) { err_add(errs, 0, NULL, "nodeStyles[%d].fill 颜色必须为 #RRGGBB", i); cJSON_Delete(root); return 0; } if (stroke && !color_ok(stroke)) { err_add(errs, 0, NULL, "nodeStyles[%d].stroke 颜色必须为 #RRGGBB", i); cJSON_Delete(root); return 0; } }
    cJSON *ks = cJSON_GetObjectItemCaseSensitive(root, "kinds"); int nks = cJSON_IsArray(ks) ? cJSON_GetArraySize(ks) : 0;
    for (int i = 0; i < nks; i++) { cJSON *k = cJSON_GetArrayItem(ks, i); if (!cJSON_IsObject(k)) continue; const char *kind = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(k, "kind")); const char *shape = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(k, "shape")); if (!kind || !*kind) { err_add(errs, 0, NULL, "kinds[%d] 缺少 kind", i); cJSON_Delete(root); return 0; } if (shape && !shape_ok(shape)) { err_add(errs, 0, NULL, "kinds[%d].shape='%s' 不在允许枚举内", i, shape); cJSON_Delete(root); return 0; } }
    flowc_mkdir("backend"); flowc_mkdir("backend/libs"); flowc_mkdir(CUSTOM_DIR);
    char *out = cJSON_Print(root); char *path = custom_path(name); int ok = write_file_all(path, out); free(out); if (!ok) err_add(errs, 0, NULL, "无法写入自定义库文件 %s", path); free(path); free(self_raw_old);
    *out_name = xstrdup(name); cJSON_Delete(root); return ok;
}
char *libs_get_json(const char *name) { if (!valid_lib_name(name)) return NULL; char *raw = load_custom_raw(name); if (!raw) return NULL; /* normalize to pretty? return raw */ return raw; }
int libs_delete(const char *name, ErrList *errs) {
    if (!valid_lib_name(name)) { err_add(errs, 0, NULL, "库名非法"); return 0; }
    if (is_builtin_lib(name)) { err_add(errs, 0, NULL, "内置库 %s 不能删除", name); return 0; }
    char *p = custom_path(name); if (access(p, F_OK) != 0) { err_add(errs, 0, NULL, "自定义库 %s 不存在", name); free(p); return 0; }
    int rc = remove(p); free(p); if (rc != 0) { err_add(errs, 0, NULL, "删除自定义库 %s 失败", name); return 0; } return 1;
}
const char *lib_header_for(const char *name) {
    static char buf[160];
    if (is_builtin_lib(name)) return name;
    char *raw = load_custom_raw(name); if (raw) { cJSON *o = cJSON_Parse(raw); free(raw); if (o) { const char *h = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(o, "header")); if (h && *h) { snprintf(buf, sizeof(buf), "%s", h); cJSON_Delete(o); return buf; } cJSON_Delete(o); } }
    snprintf(buf, sizeof(buf), "%s.h", name); return buf;
}
static Func *find_stub_or_add(Program *p, const char *name) {
    Func *ex = program_find_func(p, name); if (ex) return ex;
    return NULL;
}
/* Parse included custom libraries and merge their definitions into p. */
int libs_load_custom_for_program(Program *p, ErrList *errs, int depth) {
    if (depth > 3) return 1;
    for (int ii = 0; ii < p->nincludes; ii++) {
        const char *inc = p->includes[ii]; if (is_builtin_lib(inc)) continue;
        char *raw = load_custom_raw(inc);
        if (!raw) { err_add(errs, 0, NULL, "未知库或未导入的自定义库：%s（请先在预处理区导入 .lib.json）", inc); return 0; }
        cJSON *root = cJSON_Parse(raw); free(raw); if (!root) { err_add(errs, 0, NULL, "自定义库 %s 的 JSON 损坏", inc); return 0; }
        cJSON *fns = cJSON_GetObjectItemCaseSensitive(root, "functions"); int nf = cJSON_IsArray(fns) ? cJSON_GetArraySize(fns) : 0;
        for (int i = 0; i < nf; i++) {
            cJSON *fo = cJSON_GetArrayItem(fns, i); const char *code = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(fo, "code")); if (!code) continue;
            ErrList perr; err_init(&perr); Program *lp = parse_program(code, &perr);
            if (perr.n - perr.warnings > 0) { for (int k = 0; k < perr.n; k++) if (!perr.items[k].warning) err_add(errs, perr.items[k].line, NULL, "库 %s 代码解析失败：%s", inc, perr.items[k].msg); err_free(&perr); cJSON_Delete(root); return 0; }
            err_free(&perr);
            for (int fi = 0; fi < lp->nfuncs; fi++) {
                Func *lf = lp->funcs[fi]; if (!lf->is_definition) continue;
                Func *ex = program_find_func(p, lf->name);
                if (ex) {
                    if (ex->is_definition && !ex->is_lib) { err_add(errs, 0, NULL, "自定义库 %s 的函数 %s 与用户函数重名", inc, lf->name); cJSON_Delete(root); return 0; }
                    if (ex->is_definition && ex->is_lib) { err_add(errs, 0, NULL, "多个库同时定义了函数 %s", lf->name); cJSON_Delete(root); return 0; }
                    int idx = ex->index; *ex = *lf; ex->index = idx; ex->is_lib = 1; ex->is_definition = 1; ex->is_compiled = 0;
                } else {
                    lf->is_lib = 1; lf->is_compiled = 0;
                    if (p->nfuncs >= p->funccap) { p->funccap = p->funccap ? p->funccap * 2 : 16; p->funcs = xrealloc(p->funcs, sizeof(Func *) * (size_t)p->funccap); }
                    lf->index = p->nfuncs; p->funcs[p->nfuncs++] = lf;
                }
            }
        }
        cJSON_Delete(root);
    }
    return 1;
}
