#include "flowc.h"

static int expr_prec(Expr *e) {
    switch (e->kind) {
        case EX_COMMA: return 1;
        case EX_ASSIGN: return 2;
        case EX_TERNARY: return 3;
        case EX_BINARY:
            switch (e->op) {
                case TK_OROR: return 4; case TK_ANDAND: return 5; case TK_PIPE: return 6;
                case TK_CARET: return 7; case TK_AMP: return 8;
                case TK_EQ: case TK_NE: return 9;
                case TK_LT: case TK_LE: case TK_GT: case TK_GE: return 10;
                case TK_SHL: case TK_SHR: return 11;
                case TK_PLUS: case TK_MINUS: return 12;
                case TK_STAR: case TK_SLASH: case TK_PERCENT: return 13;
                default: return 12;
            }
        case EX_UNARY: case EX_ADDR: case EX_DEREF: case EX_CAST: case EX_SIZEOF_TYPE: case EX_SIZEOF_EXPR: return 14;
        case EX_POSTFIX: case EX_CALL: case EX_INDEX: case EX_MEMBER: return 15;
        default: return 16;
    }
}
static const char *binop_str(int op) {
    switch (op) {
        case TK_PLUS: return "+"; case TK_MINUS: return "-"; case TK_STAR: return "*"; case TK_SLASH: return "/"; case TK_PERCENT: return "%";
        case TK_SHL: return "<<"; case TK_SHR: return ">>"; case TK_LT: return "<"; case TK_LE: return "<="; case TK_GT: return ">"; case TK_GE: return ">=";
        case TK_EQ: return "=="; case TK_NE: return "!="; case TK_AMP: return "&"; case TK_CARET: return "^"; case TK_PIPE: return "|";
        case TK_ANDAND: return "&&"; case TK_OROR: return "||"; default: return "?";
    }
}
static const char *assignop_str(int op) {
    switch (op) { case AOP_ADD: return "+="; case AOP_SUB: return "-="; case AOP_MUL: return "*="; case AOP_DIV: return "/="; case AOP_MOD: return "%=";
        case AOP_AND: return "&="; case AOP_OR: return "|="; case AOP_XOR: return "^="; case AOP_SHL: return "<<="; case AOP_SHR: return ">>="; default: return "="; }
}
/** Length of one valid UTF-8 sequence at s, or 0 when the bytes are not valid UTF-8. */
static int utf8_seq_len(const unsigned char *s, int n) {
    unsigned char c = s[0];
    if (c >= 0xC2 && c <= 0xDF) return (n >= 2 && (s[1] & 0xC0) == 0x80) ? 2 : 0;
    if (c >= 0xE0 && c <= 0xEF) {
        if (n < 3 || (s[1] & 0xC0) != 0x80 || (s[2] & 0xC0) != 0x80) return 0;
        if (c == 0xE0 && s[1] < 0xA0) return 0;             /* overlong */
        if (c == 0xED && s[1] > 0x9F) return 0;             /* UTF-16 surrogate */
        return 3;
    }
    if (c >= 0xF0 && c <= 0xF4) {
        if (n < 4 || (s[1] & 0xC0) != 0x80 || (s[2] & 0xC0) != 0x80 || (s[3] & 0xC0) != 0x80) return 0;
        if (c == 0xF0 && s[1] < 0x90) return 0;             /* overlong */
        if (c == 0xF4 && s[1] > 0x8F) return 0;             /* beyond U+10FFFF */
        return 4;
    }
    return 0;
}
char *quote_c_string(const unsigned char *s, int len) {
    Buf b; buf_init(&b); buf_putc(&b, '"');
    for (int i = 0; i < len; i++) {
        unsigned char c = s[i];
        switch (c) { case '\\': buf_puts(&b, "\\\\"); break; case '"': buf_puts(&b, "\\\""); break; case '\n': buf_puts(&b, "\\n"); break; case '\t': buf_puts(&b, "\\t"); break; case '\r': buf_puts(&b, "\\r"); break; case '\0': buf_puts(&b, "\\0"); break;
            default:
                if (c >= 32 && c < 127) buf_putc(&b, (char)c);
                else if (c >= 128) {
                    int n = utf8_seq_len(s + i, len - i);
                    /* Keep valid UTF-8 (Chinese, emoji, other scripts) readable in graph nodes,
                     * printf/scanf templates and regenerated C. Escape only orphaned bytes. */
                    if (n > 0) { buf_putn(&b, (const char *)(s + i), (size_t)n); i += n - 1; }
                    else buf_printf(&b, "\\%03o", c);
                } else buf_printf(&b, "\\%03o", c);
        }
    }
    buf_putc(&b, '"'); return buf_take(&b);
}
void expr_print(Buf *b, Expr *e, int parent, int right) {
    (void)right;
    if (!e) { buf_puts(b, "<null>"); return; }
    int p = expr_prec(e); int wrap = p < parent;
    if (wrap) buf_putc(b, '(');
    switch (e->kind) {
        case EX_INT:
            if (e->type && e->type->kind == TY_FLOAT) {
                char nb[64]; snprintf(nb, sizeof(nb), "%.17g", e->fval);
                buf_puts(b, nb);
                if (!strchr(nb, '.') && !strchr(nb, 'e') && !strchr(nb, 'E')) buf_puts(b, ".0");
                if (e->type->bits == 32) buf_puts(b, "f");
                break;
            }
            if (e->lit_unsigned) buf_printf(b, "%llu", (unsigned long long)e->uval);
            else if (e->ival == INT64_MIN) buf_puts(b, "(-9223372036854775807LL-1)");
            else buf_printf(b, "%lld", (long long)e->ival);
            if (e->lit_unsigned && (e->lit_long || e->lit_longlong || e->uval > 0xffffffffu)) buf_puts(b, "ULL");
            else if (e->lit_longlong) buf_puts(b, "LL");
            else if (e->lit_long || e->ival > 2147483647LL || e->ival < -2147483647LL - 1LL) buf_puts(b, "L");
            else if (e->lit_unsigned) buf_puts(b, "U");
            break;
        case EX_CHAR: { int c = (int)e->ival & 0xff; if (c == '\n') buf_puts(b, "'\\n'"); else if (c == '\t') buf_puts(b, "'\\t'"); else if (c == '\0') buf_puts(b, "'\\0'"); else if (c == '\\') buf_puts(b, "'\\\\'"); else if (c == '\'') buf_puts(b, "'\\''"); else if (c >= 32 && c < 127) buf_printf(b, "'%c'", c); else buf_printf(b, "'\\x%02x'", c); break; }
        default: break;
    }
    if (e->kind == EX_STR) { /* string payload is kept in name to avoid extra union fields */
        char *q = quote_c_string((unsigned char *)(e->name ? e->name : ""), e->slen); buf_puts(b, q); free(q);
    } else if (e->kind == EX_NULL) buf_puts(b, "NULL");
    else if (e->kind == EX_VAR) buf_puts(b, e->name ? e->name : "?");
    else if (e->kind == EX_UNARY) {
        const char *s = "?"; switch (e->op) { case UOP_PLUS: s = "+"; break; case UOP_MINUS: s = "-"; break; case UOP_NOT: s = "!"; break; case UOP_BNOT: s = "~"; break; case UOP_PREINC: s = "++"; break; case UOP_PREDEC: s = "--"; break; case UOP_ADDR: s = "&"; break; case UOP_DEREF: s = "*"; break; }
        buf_puts(b, s); expr_print(b, e->l, p, 0);
    } else if (e->kind == EX_ADDR) { buf_putc(b, '&'); expr_print(b, e->l, p, 0); }
    else if (e->kind == EX_DEREF) { buf_putc(b, '*'); expr_print(b, e->l, p, 0); }
    else if (e->kind == EX_POSTFIX) { expr_print(b, e->l, p, 0); buf_puts(b, e->op == UOP_POSTINC ? "++" : "--"); }
    else if (e->kind == EX_BINARY) { expr_print(b, e->l, p, 0); buf_printf(b, " %s ", binop_str(e->op)); expr_print(b, e->r, p + 1, 1); }
    else if (e->kind == EX_ASSIGN) { expr_print(b, e->l, p + 1, 0); buf_printf(b, " %s ", assignop_str(e->op)); expr_print(b, e->r, p, 1); }
    else if (e->kind == EX_COMMA) { expr_print(b, e->l, p, 0); buf_puts(b, ", "); expr_print(b, e->r, p + 1, 1); }
    else if (e->kind == EX_TERNARY) { expr_print(b, e->l, p + 1, 0); buf_puts(b, " ? "); expr_print(b, e->r, 0, 0); buf_puts(b, " : "); expr_print(b, e->third, p, 1); }
    else if (e->kind == EX_CALL) {
        buf_puts(b, e->name ? e->name : "?"); buf_putc(b, '(');
        for (int i = 0; i < e->nargs; i++) { if (i) buf_puts(b, ", "); expr_print(b, e->args[i], 2, 0); }
        buf_putc(b, ')');
    } else if (e->kind == EX_CAST) { buf_puts(b, "("); char *ts = type_to_str(e->cast_type); buf_puts(b, ts); free(ts); buf_putc(b, ')'); expr_print(b, e->l, p, 0); }
    else if (e->kind == EX_SIZEOF_TYPE) { buf_puts(b, "sizeof("); char *ts = type_to_str(e->cast_type); buf_puts(b, ts); free(ts); buf_putc(b, ')'); }
    else if (e->kind == EX_SIZEOF_EXPR) { buf_puts(b, "sizeof("); expr_print(b, e->l, 0, 0); buf_putc(b, ')'); }
    else if (e->kind == EX_INDEX) { expr_print(b, e->l, p, 0); buf_putc(b, '['); expr_print(b, e->r, 0, 0); buf_putc(b, ']'); }
    else if (e->kind == EX_MEMBER) { expr_print(b, e->l, p, 0); buf_puts(b, e->is_arrow ? "->" : "."); buf_puts(b, e->member); }
    else if (e->kind == EX_INIT_LIST) { buf_putc(b, '{'); for (int i = 0; i < e->nitems; i++) { if (i) buf_puts(b, ", "); expr_print(b, e->items[i], 2, 0); } if (e->nitems == 1) buf_puts(b, ", "); buf_putc(b, '}'); }
    if (wrap) buf_putc(b, ')');
    (void)right;
}
char *expr_to_str(Expr *e) { Buf b; buf_init(&b); expr_print(&b, e, 0, 0); return buf_take(&b); }
char *var_decl_str(Var *v, int with_init, int with_static) {
    Buf b; buf_init(&b);
    if (with_static && v->storage == 3) buf_puts(&b, "static ");
    char *d = type_decl(v->type, v->name); buf_puts(&b, d); free(d);
    if (with_init && v->init) { buf_puts(&b, " = "); expr_print(&b, v->init, 2, 0); }
    buf_putc(&b, ';'); return buf_take(&b);
}
