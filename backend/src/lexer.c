#include "flowc.h"

void tv_push(TokenVec *tv, Token t) {
    if (tv->n + 1 >= tv->cap) { tv->cap = tv->cap ? tv->cap * 2 : 256; tv->t = xrealloc(tv->t, sizeof(Token) * (size_t)tv->cap); }
    tv->t[tv->n++] = t;
}
void tv_free(TokenVec *tv) {
    for (int i = 0; i < tv->n; i++) { free(tv->t[i].text); free(tv->t[i].sval); }
    free(tv->t); memset(tv, 0, sizeof(*tv));
}
/** Keep the original spelling alongside the parsed value. Opaque unsupported statements are
 * reconstructed from these exact lexemes for their process nodes and for code regeneration. */
static void push_spelled(TokenVec *tv, Token *t, const char *start, const char *end) {
    if (!t->text) t->text = xstrndup(start, (size_t)(end - start));
    tv_push(tv, *t);
}

static const struct { const char *s; TokKind k; } KEYWORDS[] = {
    {"int", TK_INT}, {"char", TK_CHAR_KW}, {"void", TK_VOID}, {"short", TK_SHORT},
    {"long", TK_LONG}, {"unsigned", TK_UNSIGNED}, {"signed", TK_SIGNED},
    {"struct", TK_STRUCT}, {"union", TK_UNION}, {"enum", TK_ENUM},
    {"typedef", TK_TYPEDEF}, {"static", TK_STATIC}, {"const", TK_CONST},
    {"volatile", TK_VOLATILE}, {"extern", TK_EXTERN}, {"inline", TK_INLINE},
    {"auto", TK_AUTO}, {"register", TK_REGISTER}, {"restrict", TK_RESTRICT},
    {"float", TK_FLOAT}, {"double", TK_DOUBLE},
    {"if", TK_IF}, {"else", TK_ELSE}, {"while", TK_WHILE}, {"do", TK_DO}, {"for", TK_FOR},
    {"break", TK_BREAK}, {"continue", TK_CONTINUE}, {"return", TK_RETURN},
    {"sizeof", TK_SIZEOF}, {"switch", TK_SWITCH}, {"case", TK_CASE}, {"default", TK_DEFAULT},
    {"goto", TK_GOTO}, {"true", TK_TRUE}, {"false", TK_FALSE}, {"NULL", TK_NULL},
    {NULL, 0}
};

static int hexval(int c) { if (c >= '0' && c <= '9') return c - '0'; c = tolower(c); if (c >= 'a' && c <= 'f') return c - 'a' + 10; return -1; }

static int read_escape(const char **pp, int *line, ErrList *errs, int ln) {
    const char *p = *pp; /* points after backslash */
    int c = (unsigned char)*p++;
    int v;
    switch (c) {
        case 'n': v = '\n'; break; case 't': v = '\t'; break; case 'r': v = '\r'; break;
        case '0': case '1': case '2': case '3': case '4': case '5': case '6': case '7': {
            v = c - '0'; int k = 0;
            while (k < 2 && *p >= '0' && *p <= '7') { v = v * 8 + (*p - '0'); p++; k++; }
            break;
        }
        case 'x': { v = 0; int k = 0; while (hexval((unsigned char)*p) >= 0) { v = v * 16 + hexval((unsigned char)*p); p++; k++; } if (!k) err_add(errs, ln, NULL, "无效的 \\x 转义"); break; }
        case '\\': v = '\\'; break; case '\'': v = '\''; break; case '"': v = '"'; break;
        case 'a': v = '\a'; break; case 'b': v = '\b'; break; case 'f': v = '\f'; break; case 'v': v = '\v'; break;
        case '?': v = '?'; break; case '\n': (*line)++; v = -1; break; /* line continuation */
        default: v = c; break;
    }
    *pp = p; return v;
}

int lex_source(const char *src, TokenVec *out, ErrList *errs) {
    TokenVec tv; memset(&tv, 0, sizeof(tv));
    const char *p = src; int line = 1, col = 1;
    while (*p) {
        unsigned char c = (unsigned char)*p;
        if (c == '\n') { line++; col = 1; p++; continue; }
        if (c == ' ' || c == '\t' || c == '\r' || c == '\f' || c == '\v') { p++; col++; continue; }
        if (c == '/' && p[1] == '/') { while (*p && *p != '\n') p++; continue; }
        if (c == '/' && p[1] == '*') {
            int sl = line; p += 2;
            while (*p && !(p[0] == '*' && p[1] == '/')) { if (*p == '\n') line++; p++; }
            if (!*p) { err_add(errs, sl, NULL, "块注释没有闭合"); *out = tv; return 0; }
            p += 2; continue;
        }
        Token t; memset(&t, 0, sizeof(t)); t.line = line; t.col = col; const char *tok_start = p;
        if (isalpha(c) || c == '_') {
            const char *st = p; while (isalnum((unsigned char)*p) || *p == '_') p++;
            int n = (int)(p - st); t.sval = xstrndup(st, (size_t)n); t.slen = n; t.kind = TK_ID;
            for (int i = 0; KEYWORDS[i].s; i++) if ((int)strlen(KEYWORDS[i].s) == n && memcmp(KEYWORDS[i].s, st, (size_t)n) == 0) { t.kind = KEYWORDS[i].k; break; }
            col += n; push_spelled(&tv, &t, tok_start, p); continue;
        }
        if (isdigit(c)) {
            const char *st = p; int base = 10;
            /* Decimal floating literal: digits [. digits] [e[+-]digits] [f|F|l|L]. */
            if (!(c == '0' && (p[1] == 'x' || p[1] == 'X' || p[1] == 'b' || p[1] == 'B'))) {
                const char *fp = p; while (isdigit((unsigned char)*fp)) fp++;
                int iso = (*fp == '.' && fp[1] != '.'); int isexp = (*fp == 'e' || *fp == 'E');
                if (iso || isexp) {
                    const char *q = fp;
                    if (*q == '.') { q++; while (isdigit((unsigned char)*q)) q++; }
                    if (*q == 'e' || q == 'E') { q++; if (*q == '+' || *q == '-') q++; while (isdigit((unsigned char)*q)) q++; }
                    char *tmp = xstrndup(p, (size_t)(q - p)); char *endp = NULL; errno = 0; double dv = strtod(tmp, &endp);
                    if (endp == tmp || errno == ERANGE) err_add(errs, line, NULL, "无效的浮点常量 %s", tmp);
                    free(tmp); p = q; int isf = 0;
                    if (*p == 'f' || *p == 'F') { isf = 1; dv = (double)(float)dv; p++; }
                    else if (*p == 'l' || *p == 'L') p++;
                    t.kind = TK_NUM; t.is_float = 1; t.fval = dv;
                    if (isf) t.is_long = 0; /* suffix recorded through fval precision; literal type is float */
                    /* f suffix is encoded as is_long==1 only for type selection below */
                    t.is_long = isf;
                    col += (int)(p - (st)); push_spelled(&tv, &t, tok_start, p); continue;
                }
            }
            if (c == '0' && (p[1] == 'x' || p[1] == 'X')) { base = 16; p += 2; st = p; while (isxdigit((unsigned char)*p)) p++; }
            else if (c == '0' && (p[1] == 'b' || p[1] == 'B')) { base = 2; p += 2; st = p; while (*p == '0' || *p == '1') p++; }
            else if (c == '0' && isdigit((unsigned char)p[1])) { base = 8; p++; st = p; while (*p >= '0' && *p <= '7') p++; }
            else { while (isdigit((unsigned char)*p)) p++; }
            uint64_t v = 0; const char *q = st;
            for (; q < p; q++) { int d = (*q >= 'a') ? *q - 'a' + 10 : (*q >= 'A' ? *q - 'A' + 10 : *q - '0'); if (d >= base) break; v = v * (uint64_t)base + (uint64_t)d; }
            if (p == st && base == 16) { err_add(errs, line, NULL, "无效的十六进制常量"); p += 1; }
            t.kind = TK_NUM; t.uval = v; t.ival = (int64_t)v;
            while (*p == 'u' || *p == 'U' || *p == 'l' || *p == 'L') {
                if (*p == 'u' || *p == 'U') t.is_unsigned = 1;
                else { if (p[1] == *p) { t.is_longlong = 1; p++; } else t.is_long = 1; }
                p++;
            }
            col += (int)(p - (st - (base == 16 ? 2 : 1))); push_spelled(&tv, &t, tok_start, p); continue;
        }
        if (c == '\'') {
            p++; int v = 0;
            if (*p == '\\') { p++; v = read_escape(&p, &line, errs, line); }
            else if (*p) { v = (unsigned char)*p++; }
            if (*p != '\'') { err_add(errs, line, NULL, "字符常量没有闭合"); while (*p && *p != '\'' && *p != '\n') p++; }
            if (*p == '\'') p++;
            t.kind = TK_CHAR; t.ival = (int)(signed char)(v < 0 ? 0 : v); t.uval = (uint64_t)t.ival; push_spelled(&tv, &t, tok_start, p); col += 3; continue;
        }
        if (c == '"') {
            Buf b; buf_init(&b); p++;
            while (*p && *p != '"' && *p != '\n') {
                if (*p == '\\') { p++; int v = read_escape(&p, &line, errs, line); if (v >= 0) buf_putc(&b, (char)v); }
                else { buf_putc(&b, *p); p++; }
            }
            if (*p == '"') p++; else err_add(errs, line, NULL, "字符串常量没有闭合");
            t.kind = TK_STR; { int sl = (int)b.len; t.sval = buf_take(&b); t.slen = sl; }
            push_spelled(&tv, &t, tok_start, p); col += 2; continue;
        }
        /* punctuators */
        struct { const char *s; TokKind k; } P[] = {
            {">>=", TK_SHREQ}, {"<<=", TK_SHLEQ}, {"...", TK_ELLIPSIS},
            {"++", TK_PLUSPLUS}, {"--", TK_MINUSMINUS}, {"->", TK_ARROW}, {"&&", TK_ANDAND}, {"||", TK_OROR},
            {"==", TK_EQ}, {"!=", TK_NE}, {"<=", TK_LE}, {">=", TK_GE}, {"<<", TK_SHL}, {">>", TK_SHR},
            {"+=", TK_PLUSEQ}, {"-=", TK_MINUSEQ}, {"*=", TK_STAREQ}, {"/=", TK_SLASHEQ}, {"%=", TK_PERCENTEQ},
            {"&=", TK_AMPEQ}, {"|=", TK_PIPEEQ}, {"^=", TK_CARETEQ},
            {"(", TK_LPAREN}, {")", TK_RPAREN}, {"{", TK_LBRACE}, {"}", TK_RBRACE}, {"[", TK_LBRACKET}, {"]", TK_RBRACKET},
            {";", TK_SEMI}, {",", TK_COMMA}, {".", TK_DOT}, {"?", TK_QUESTION}, {":", TK_COLON},
            {"+", TK_PLUS}, {"-", TK_MINUS}, {"*", TK_STAR}, {"/", TK_SLASH}, {"%", TK_PERCENT},
            {"&", TK_AMP}, {"|", TK_PIPE}, {"^", TK_CARET}, {"~", TK_TILDE}, {"!", TK_BANG}, {"=", TK_ASSIGN},
            {"<", TK_LT}, {">", TK_GT}, {NULL, 0}
        };
        int matched = 0;
        for (int i = 0; P[i].s; i++) {
            size_t n = strlen(P[i].s);
            if (strncmp(p, P[i].s, n) == 0) { t.kind = P[i].k; p += n; col += (int)n; push_spelled(&tv, &t, tok_start, p); matched = 1; break; }
        }
        if (!matched) { err_add(errs, line, NULL, "无法识别的字符 '%c'", c); p++; col++; }
    }
    Token e; memset(&e, 0, sizeof(e)); e.kind = TK_EOF; e.line = line; tv_push(&tv, e);
    *out = tv; return 1;
}

/* ---------------- directives ---------------- */
static char *trim(char *s) {
    while (*s == ' ' || *s == '\t') s++;
    char *e = s + strlen(s); while (e > s && (e[-1] == ' ' || e[-1] == '\t' || e[-1] == '\r' || e[-1] == '\n')) *--e = 0;
    return s;
}
void add_include(Program *p, const char *name) {
    for (int i = 0; i < p->nincludes; i++) if (strcmp(p->includes[i], name) == 0) return;
    if (p->nincludes >= p->inc_cap) { p->inc_cap = p->inc_cap ? p->inc_cap * 2 : 8; p->includes = xrealloc(p->includes, sizeof(char *) * (size_t)p->inc_cap); }
    p->includes[p->nincludes++] = xstrdup(name);
}
int program_has_include(Program *p, const char *name) { for (int i = 0; i < p->nincludes; i++) if (strcmp(p->includes[i], name) == 0) return 1; return 0; }
void program_add_define(Program *p, const char *name, const char *value) {
    for (int i = 0; i < p->ndefines; i++) if (strcmp(p->defines[i].name, name) == 0) { free(p->defines[i].value); p->defines[i].value = xstrdup(value ? value : ""); return; }
    if (p->ndefines >= p->defcap) { p->defcap = p->defcap ? p->defcap * 2 : 8; p->defines = xrealloc(p->defines, sizeof(DefineEntry) * (size_t)p->defcap); }
    p->defines[p->ndefines].name = xstrdup(name); p->defines[p->ndefines].value = xstrdup(value ? value : ""); p->defines[p->ndefines].line = 0; p->ndefines++;
}

void extract_directives(const char *code, char ***includes, int *nincludes, DefineEntry **defs, int *ndefs, char **clean, ErrList *errs) {
    *includes = NULL; *nincludes = 0; *defs = NULL; *ndefs = 0;
    Buf out; buf_init(&out);
    int inc_cap = 0, def_cap = 0, lineNo = 0;
    const char *p = code;
    while (*p || lineNo == 0) {
        const char *e = strchr(p, '\n'); if (!e) e = p + strlen(p);
        size_t len = (size_t)(e - p); lineNo++;
        const char *q = p; while (q < e && (*q == ' ' || *q == '\t')) q++;
        if (q < e && *q == '#') {
            q++;
            while (q < e && (*q == ' ' || *q == '\t')) q++;
            if ((size_t)(e - q) >= 7 && strncmp(q, "include", 7) == 0) {
                q += 7; while (q < e && (*q == ' ' || *q == '\t')) q++;
                char close = 0; const char *st = NULL, *en = NULL;
                if (q < e && *q == '<') { q++; st = q; while (q < e && *q != '>') q++; if (q < e) { en = q; close = '>'; } }
                else if (q < e && *q == '"') { q++; st = q; while (q < e && *q != '"') q++; if (q < e) { en = q; close = '"'; } }
                if (close && st) {
                    char *name = xstrndup(st, (size_t)(en - st));
                    if (close == '"') { size_t n = strlen(name); if (n > 2 && strcmp(name + n - 2, ".h") == 0) name[n - 2] = 0; }
                    int dup = 0; for (int i = 0; i < *nincludes; i++) if (strcmp((*includes)[i], name) == 0) dup = 1;
                    if (!dup) { if (*nincludes >= inc_cap) { inc_cap = inc_cap ? inc_cap * 2 : 8; *includes = xrealloc(*includes, sizeof(char *) * (size_t)inc_cap); } (*includes)[(*nincludes)++] = xstrdup(name); }
                    free(name);
                } else if (errs) err_add(errs, lineNo, NULL, "#include 语法错误");
                /* preserve line count, blank the directive */
            } else if ((size_t)(e - q) >= 6 && strncmp(q, "define", 6) == 0) {
                q += 6; while (q < e && (*q == ' ' || *q == '\t')) q++;
                const char *ns = q; while (q < e && (isalnum((unsigned char)*q) || *q == '_')) q++;
                if (q == ns) { if (errs) err_add(errs, lineNo, NULL, "#define 缺少宏名"); }
                else {
                    char *name = xstrndup(ns, (size_t)(q - ns));
                    if (q < e && *q == '(') { /* function-like macro: P1 */
                    if (errs) err_warn(errs, lineNo, NULL, "函数式宏（#define %s(...)）暂不支持，已忽略该宏定义", name);
                    } else {
                        while (q < e && (*q == ' ' || *q == '\t')) q++;
                        char *val = xstrndup(q, (size_t)(e - q)); char *tv = trim(val);
                        int dup = 0; for (int i = 0; i < *ndefs; i++) if (strcmp((*defs)[i].name, name) == 0) { free((*defs)[i].value); (*defs)[i].value = xstrdup(tv); dup = 1; }
                        if (!dup) { if (*ndefs >= def_cap) { def_cap = def_cap ? def_cap * 2 : 8; *defs = xrealloc(*defs, sizeof(DefineEntry) * (size_t)def_cap); } (*defs)[*ndefs].name = xstrdup(name); (*defs)[*ndefs].value = xstrdup(tv); (*defs)[*ndefs].line = lineNo; (*ndefs)++; }
                        free(val);
                    }
                    free(name);
                }
            } else if ((size_t)(e - q) >= 2 && strncmp(q, "if", 2) == 0) {
                if (errs) err_warn(errs, lineNo, NULL, "暂不支持条件编译指令，已忽略该预处理行");
            } else {
                if (errs) err_warn(errs, lineNo, NULL, "不支持的预处理指令，已忽略该行");
            }
            buf_putc(&out, '\n');
        } else {
            buf_putn(&out, p, len); buf_putc(&out, '\n');
        }
        if (!*e) break; p = e + 1;
    }
    *clean = buf_take(&out);
}
