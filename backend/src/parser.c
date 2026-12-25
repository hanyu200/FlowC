#include "flowc.h"

typedef struct Scope {
    Var **vars; int n, cap; struct Scope *parent;
} Scope;

typedef struct {
    Program *p; Token *t; int n, pos; ErrList *errs; jmp_buf jb;
    Scope *scope; Func *fn; int anon; int loop_depth; int block_depth;
} Parser;

static Expr *parse_expression(Parser *ps);
static Expr *parse_assignment(Parser *ps);
static Expr *parse_conditional(Parser *ps);
static Expr *parse_unary(Parser *ps);
static Stmt *parse_statement(Parser *ps);
static Stmt *parse_statement_core(Parser *ps);
static Expr *parse_if_condition(Parser *ps, char **raw_out);
static char *opaque_text(Parser *ps, int start, int end);
static Stmt *parse_compound(Parser *ps, int new_scope);
static Type *parse_declspec(Parser *ps, int *is_typedef, int *is_static, int *is_extern);
static void parse_declarator(Parser *ps, Type *base, char **out_name, int allow_abstract,
                             Type **out_type, int *out_is_func, Var ***out_params, int *out_nparams);
static Expr *parse_initializer(Parser *ps);
const char *tok_kind_text(TokKind k);

static TokKind cur(Parser *ps) { return ps->t[ps->pos].kind; }
static int at(Parser *ps, TokKind k) { return cur(ps) == k; }
static Token *tok(Parser *ps) { return &ps->t[ps->pos]; }
static Token *advance(Parser *ps) { Token *t = &ps->t[ps->pos]; if (t->kind != TK_EOF) ps->pos++; return t; }
static int accept(Parser *ps, TokKind k) { if (cur(ps) == k) { advance(ps); return 1; } return 0; }
static void perr(Parser *ps, int line, const char *fmt, ...) {
    char buf[600]; va_list ap; va_start(ap, fmt); vsnprintf(buf, sizeof(buf), fmt, ap); va_end(ap);
    err_add(ps->errs, line, NULL, "%s", buf);
    longjmp(ps->jb, 1);
}
static int expect(Parser *ps, TokKind k, const char *what) {
    if (cur(ps) == k) { advance(ps); return 1; }
    Token *t = tok(ps); perr(ps, t->line, "语法错误：此处需要 %s（第 %d 行，第 %d 列附近，遇到 '%s'）", what, t->line, t->col, t->sval ? t->sval : tok_kind_text(t->kind));
    return 0;
}
static Expr *new_expr(ExprKind k, Type *t, int line) { Expr *e = xcalloc(1, sizeof(Expr)); e->kind = k; e->type = t; e->line = line; return e; }
static Stmt *new_stmt(StmtKind k, int line) { Stmt *s = xcalloc(1, sizeof(Stmt)); s->kind = k; s->line = line; s->gid = -1; s->step_gid = -1; s->end_gid = -1; return s; }

/* ---------- scopes ---------- */
static void push_scope(Parser *ps) { Scope *s = xcalloc(1, sizeof(Scope)); s->parent = ps->scope; ps->scope = s; }
static void pop_scope(Parser *ps) { Scope *s = ps->scope; if (!s) return; ps->scope = s->parent; free(s->vars); free(s); }
static Var *scope_find_local(Parser *ps, const char *name) {
    for (Scope *s = ps->scope; s; s = s->parent) for (int i = 0; i < s->n; i++) if (strcmp(s->vars[i]->name, name) == 0) return s->vars[i];
    return NULL;
}
static Var *lookup_var(Parser *ps, const char *name) {
    Var *v = scope_find_local(ps, name); if (v) return v;
    if (ps->p) for (int i = 0; i < ps->p->nglobals; i++) if (ps->p->globals[i]->storage == 2 && strcmp(ps->p->globals[i]->name, name) == 0) return ps->p->globals[i];
    return NULL;
}
static void scope_add(Scope *s, Var *v) {
    if (s->n >= s->cap) { s->cap = s->cap ? s->cap * 2 : 8; s->vars = xrealloc(s->vars, sizeof(Var *) * (size_t)s->cap); }
    s->vars[s->n++] = v;
}
/* declares a variable; returns Var*. Duplicate handling as designed. */
static Var *declare_var(Parser *ps, const char *name, Type *type, int storage, Expr *init, int line, int is_for_init, int allow_shadow) {
    if (!name || !*name) perr(ps, line, "声明缺少变量名");
    if (!is_for_init) {
        for (Scope *s = ps->scope; s; s = s->parent) for (int i = 0; i < s->n; i++) if (strcmp(s->vars[i]->name, name) == 0) perr(ps, line, "变量重复定义：%s（同一函数内不允许同名遮蔽）", name);
        if (!ps->fn) for (int i = 0; i < ps->p->nglobals; i++) if (ps->p->globals[i]->storage == 2 && strcmp(ps->p->globals[i]->name, name) == 0) perr(ps, line, "全局变量重复定义：%s", name);
    } else {
        for (int i = 0; ps->scope && i < ps->scope->n; i++) if (strcmp(ps->scope->vars[i]->name, name) == 0) perr(ps, line, "变量重复定义：%s", name);
    }
    if (type->kind == TY_VOID) perr(ps, line, "变量 %s 不能是 void 类型", name);
    if (type->kind == TY_STRUCT && (!type->sdef || !type->sdef->complete)) perr(ps, line, "struct %s 尚未定义完整，不能定义该类型的变量 %s", type->sdef ? type->sdef->tag : "?", name);
    if (type->kind == TY_ARRAY && type->len <= 0 && !init) { /* allow temporarily for unsized arrays with initializer only */ }
    Var *v = xcalloc(1, sizeof(Var)); v->init_gid = -1; v->name = xstrdup(name); v->type = type; v->storage = storage; v->init = init; v->line = line; v->is_for_init = is_for_init; v->owner = ps->fn;
    if (ps->fn) {
        func_add_var(ps->fn, v);
        if (!is_for_init) {
            Func *f = ps->fn;
            if (f->ndecl_order >= f->decl_cap) { f->decl_cap = f->decl_cap ? f->decl_cap * 2 : 16; f->decl_order = xrealloc(f->decl_order, sizeof(Var *) * (size_t)f->decl_cap); }
            f->decl_order[f->ndecl_order++] = v;
        }
        if (storage == 3) program_add_global(ps->p, v);
    } else program_add_global(ps->p, v);
    if (ps->scope) scope_add(ps->scope, v);
    return v;
}

/* ---------- constant evaluation ---------- */
static int eval_const_expr(Expr *e, int64_t *out) {
    if (!e) return 0;
    switch (e->kind) {
        case EX_INT: case EX_CHAR: *out = e->ival; return 1;
        case EX_NULL: *out = 0; return 1;
        case EX_CAST: { int64_t v; if (!eval_const_expr(e->l, &v)) return 0; int64_t mask = e->cast_type->bits >= 64 ? -1LL : ((1LL << e->cast_type->bits) - 1); v &= mask; if (!e->cast_type->is_unsigned && e->cast_type->bits < 64 && (v & (1LL << (e->cast_type->bits - 1)))) v |= ~mask; *out = v; return 1; }
        case EX_SIZEOF_TYPE: *out = e->cast_type->size; return 1;
        case EX_SIZEOF_EXPR: if (!e->l || !e->l->type) return 0; *out = e->l->type->size; return 1;
        case EX_UNARY: { int64_t v; if (!eval_const_expr(e->l, &v)) return 0; switch (e->op) { case UOP_PLUS: *out = v; return 1; case UOP_MINUS: *out = -v; return 1; case UOP_NOT: *out = !v; return 1; case UOP_BNOT: *out = ~v; return 1; } return 0; }
        case EX_BINARY: { int64_t a, b; if (!eval_const_expr(e->l, &a) || !eval_const_expr(e->r, &b)) return 0; switch (e->op) { case TK_PLUS: *out = a + b; return 1; case TK_MINUS: *out = a - b; return 1; case TK_STAR: *out = a * b; return 1; case TK_SLASH: if (!b) return 0; *out = a / b; return 1; case TK_PERCENT: if (!b) return 0; *out = a % b; return 1; case TK_SHL: *out = a << b; return 1; case TK_SHR: *out = a >> b; return 1; case TK_AMP: *out = a & b; return 1; case TK_PIPE: *out = a | b; return 1; case TK_CARET: *out = a ^ b; return 1; case TK_LT: *out = a < b; return 1; case TK_LE: *out = a <= b; return 1; case TK_GT: *out = a > b; return 1; case TK_GE: *out = a >= b; return 1; case TK_EQ: *out = a == b; return 1; case TK_NE: *out = a != b; return 1; case TK_ANDAND: *out = a && b; return 1; case TK_OROR: *out = a || b; return 1; } return 0; }
        case EX_TERNARY: { int64_t c, a, b; if (!eval_const_expr(e->l, &c)) return 0; if (c) { if (!eval_const_expr(e->r, &a)) return 0; *out = a; } else { if (!eval_const_expr(e->third, &b)) return 0; *out = b; } return 1; }
        case EX_COMMA: return eval_const_expr(e->r, out);
        default: return 0;
    }
}

/* ---------- declaration specifiers ---------- */
static Type *parse_struct_spec(Parser *ps) {
    int line = tok(ps)->line;
    char *tag = NULL;
    if (at(ps, TK_ID)) { tag = xstrdup(tok(ps)->sval); advance(ps); }
    if (at(ps, TK_LBRACE)) {
        StructDef *sd = NULL;
        if (tag) { sd = program_find_struct(ps->p, tag); if (sd && sd->complete) perr(ps, line, "struct %s 重复定义", tag); }
        if (!sd) {
            if (tag) sd = program_new_struct(ps->p, tag, line);
            else { char anonbuf[48]; snprintf(anonbuf, sizeof(anonbuf), "__anon_struct_%d", ++ps->anon); sd = program_new_struct(ps->p, anonbuf, line); }
        }
        sd->line = line; sd->complete = 0;
        advance(ps);
        while (!at(ps, TK_RBRACE)) {
            if (at(ps, TK_EOF)) perr(ps, line, "struct %s 定义缺少 }", sd->tag);
            int td = 0, st = 0, ex = 0; Type *base = parse_declspec(ps, &td, &st, &ex);
            if (td || st || ex) perr(ps, tok(ps)->line, "struct 成员前不能使用存储类");
            if (accept(ps, TK_SEMI)) continue;
            for (;;) {
                char *mname = NULL; Type *mt = NULL; int isfn = 0; Var **pp = NULL; int np = 0;
                parse_declarator(ps, base, &mname, 0, &mt, &isfn, &pp, &np);
                if (isfn) perr(ps, tok(ps)->line, "struct 成员不支持函数声明");
                if (at(ps, TK_COLON)) perr(ps, tok(ps)->line, "暂不支持位域（P1）");
                if (!mname) perr(ps, tok(ps)->line, "struct 成员缺少名字");
                if (mt->kind == TY_STRUCT && (!mt->sdef || !mt->sdef->complete)) perr(ps, tok(ps)->line, "struct %s 的成员 %s 类型不完整（自引用只能使用指针）", sd->tag, mname);
                for (Member *om = sd->members; om; om = om->next) if (strcmp(om->name, mname) == 0) perr(ps, tok(ps)->line, "struct %s 成员重复：%s", sd->tag, mname);
                Member *m = xcalloc(1, sizeof(Member)); m->name = xstrdup(mname); m->type = mt; m->next = NULL;
                if (sd->members_tail) sd->members_tail->next = m; else sd->members = m; sd->members_tail = m;
                free(mname); mname = NULL;
                if (!accept(ps, TK_COMMA)) break;
            }
            expect(ps, TK_SEMI, "';'");
        }
        advance(ps); /* } */
        struct_finish(sd); Type *rt = type_struct(sd); free(tag); return rt;
    }
    if (!tag) perr(ps, line, "struct 缺少标签或定义体");
    StructDef *sd = program_find_struct(ps->p, tag);
    if (!sd) perr(ps, line, "未知的 struct 类型：struct %s", tag);
    free(tag); return type_struct(sd);
}

static Type *parse_declspec(Parser *ps, int *is_typedef, int *is_static, int *is_extern) {
    *is_typedef = *is_static = *is_extern = 0;
    int uns = 0, sgn = 0, sh = 0, lg = 0, in = 0, ch = 0, vd = 0, fl = 0, db = 0; Type *base = NULL;
    int any = 0;
    for (;;) {
        TokKind k = cur(ps);
        if (k == TK_TYPEDEF) { *is_typedef = 1; any = 1; advance(ps); }
        else if (k == TK_STATIC) { *is_static = 1; any = 1; advance(ps); }
        else if (k == TK_EXTERN) { *is_extern = 1; any = 1; advance(ps); }
        else if (k == TK_CONST || k == TK_VOLATILE || k == TK_INLINE || k == TK_AUTO || k == TK_REGISTER || k == TK_RESTRICT) { any = 1; advance(ps); }
        else if (k == TK_UNSIGNED) { uns = 1; any = 1; advance(ps); }
        else if (k == TK_SIGNED) { sgn = 1; any = 1; advance(ps); }
        else if (k == TK_SHORT) { sh = 1; any = 1; advance(ps); }
        else if (k == TK_LONG) { lg++; any = 1; advance(ps); }
        else if (k == TK_INT) { in = 1; any = 1; advance(ps); }
        else if (k == TK_CHAR_KW) { ch = 1; any = 1; advance(ps); }
        else if (k == TK_VOID) { vd = 1; any = 1; advance(ps); }
        else if (k == TK_STRUCT) { if (base) perr(ps, tok(ps)->line, "类型说明符冲突"); advance(ps); base = parse_struct_spec(ps); any = 1; }
        else if (k == TK_FLOAT) { fl = 1; any = 1; advance(ps); }
        else if (k == TK_DOUBLE) { db = 1; any = 1; advance(ps); }
        else if (k == TK_UNION || k == TK_ENUM) { perr(ps, tok(ps)->line, "暂不支持 %s（P1）", k == TK_UNION ? "union" : "enum"); }
        else if (k == TK_ID && !base && !in && !ch && !vd && !sh && !lg && !uns && !sgn) {
            Type *td = program_find_typedef(ps->p, tok(ps)->sval);
            if (td) { base = td; any = 1; advance(ps); }
            else if (strcmp(tok(ps)->sval, "FILE") == 0) {
                /* Standard stdio file streams are not implemented by the FlowC VM. Recognize the
                 * type only as a preview placeholder: keep the original spelling in printed C,
                 * emit a warning (not an error), and flag it so run/step is refused. */
                err_warn_blocking(ps->errs, tok(ps)->line, NULL, "FILE 文件流暂不支持：已保留为可视化占位并生成预览，解决前禁止运行 / 单步");
                base = type_int_bits(8, 0, "FILE"); any = 1; advance(ps);
            } else break;
        } else break;
    }
    if (!any) perr(ps, tok(ps)->line, "语法错误：缺少类型说明符（遇到 '%s'）", tok(ps)->sval ? tok(ps)->sval : tok_kind_text(cur(ps)));
    if (fl || db) {
        if (base || in || ch || vd || sh || uns || sgn || (fl && db)) { perr(ps, tok(ps)->line, "float/double 类型说明符冲突"); }
        return type_float_basic(db || lg > 0);
    }
    if (base) { if (in || ch || vd || sh || lg || uns || sgn) perr(ps, tok(ps)->line, "类型说明符冲突"); return base; }
    if (vd) { if (in || ch || sh || lg || uns || sgn) perr(ps, tok(ps)->line, "void 类型说明符冲突"); return type_void(); }
    (void)sgn;
    if (ch) { if (sh || lg || in) perr(ps, tok(ps)->line, "char 类型说明符冲突"); return type_basic(0, uns); }
    if (sh) return type_basic(1, uns);
    if (lg >= 2) return type_basic(4, uns);
    if (lg == 1) return type_basic(3, uns);
    (void)in; return type_basic(2, uns);
}

/* parse leading pointer stars; returns count */
static int parse_stars(Parser *ps) {
    int stars = 0;
    while (accept(ps, TK_STAR)) { stars++; while (at(ps, TK_CONST) || at(ps, TK_VOLATILE) || at(ps, TK_RESTRICT)) advance(ps); }
    return stars;
}

static void parse_declarator(Parser *ps, Type *base, char **out_name, int allow_abstract,
                             Type **out_type, int *out_is_func, Var ***out_params, int *out_nparams) {
    if (out_name) *out_name = NULL; if (out_is_func) *out_is_func = 0; if (out_params) *out_params = NULL; if (out_nparams) *out_nparams = 0;
    int stars = parse_stars(ps);
    if (at(ps, TK_LPAREN)) perr(ps, tok(ps)->line, "暂不支持带括号的复杂声明符（如函数指针/数组指针）");
    char *name = NULL;
    if (at(ps, TK_ID)) { name = xstrdup(tok(ps)->sval); advance(ps); }
    else if (!allow_abstract) perr(ps, tok(ps)->line, "语法错误：此处需要声明名");
    Type *t = base; for (int i = 0; i < stars; i++) t = type_ptr(t);
    if (at(ps, TK_LPAREN)) { /* function declarator */
        if (!name) perr(ps, tok(ps)->line, "函数声明缺少函数名");
        advance(ps);
        Var **params = NULL; int np = 0, cap = 0;
        if (at(ps, TK_RPAREN)) { advance(ps); }
        else if (at(ps, TK_VOID) && ps->t[ps->pos + 1].kind == TK_RPAREN) { advance(ps); advance(ps); }
        else {
            for (;;) {
                if (at(ps, TK_ELLIPSIS)) perr(ps, tok(ps)->line, "用户自定义可变参数函数暂不支持");
                int td = 0, st = 0, ex = 0; Type *pb = parse_declspec(ps, &td, &st, &ex);
                if (td || st) perr(ps, tok(ps)->line, "参数不能有存储类");
                char *pn = NULL; Type *pt = NULL; int pf = 0;
                parse_declarator(ps, pb, &pn, 1, &pt, &pf, NULL, NULL);
                if (pf) perr(ps, tok(ps)->line, "暂不支持函数指针参数（P1）");
                if (pt->kind == TY_ARRAY) pt = type_ptr(pt->base);
                if (!pn) pn = xasprintf("__p%d", np);
                Var *v = xcalloc(1, sizeof(Var)); v->name = pn; v->type = pt; v->storage = 1; v->line = tok(ps)->line;
                if (np >= cap) { cap = cap ? cap * 2 : 8; params = xrealloc(params, sizeof(Var *) * (size_t)cap); }
                params[np++] = v;
                if (!accept(ps, TK_COMMA)) break;
            }
            expect(ps, TK_RPAREN, "')'");
        }
        if (out_name) *out_name = name; else free(name);
        *out_type = t; if (out_is_func) *out_is_func = 1; if (out_params) *out_params = params; if (out_nparams) *out_nparams = np;
        return;
    }
    /* array suffixes */
    int dims[32], nd = 0;
    while (at(ps, TK_LBRACKET)) {
        advance(ps);
        if (nd >= 32) perr(ps, tok(ps)->line, "数组维数过多");
        if (accept(ps, TK_RBRACKET)) { dims[nd++] = 0; continue; }
        int ln = tok(ps)->line; Expr *lenE = parse_assignment(ps); int64_t len = 0;
        if (!eval_const_expr(lenE, &len) || len < 0 || len > 100000000) perr(ps, ln, "数组长度必须是非负整数常量表达式（不支持 VLA）");
        dims[nd++] = (int)len; expect(ps, TK_RBRACKET, "']'");
    }
    for (int i = nd - 1; i >= 0; i--) {
        if (dims[i] == 0 && i != 0) perr(ps, tok(ps)->line, "只有最外层数组维度可以留空");
        t = type_array(t, dims[i]);
        if (i > 0 && dims[i] > 10000000) perr(ps, tok(ps)->line, "数组过大");
    }
    if (out_name) *out_name = name; else free(name);
    *out_type = t; if (out_is_func) *out_is_func = 0;
}

/* ---------- expressions ---------- */
static Type *builtin_ret_type(const char *s) {
    if (!strcmp(s, "int")) return type_basic(2, 0);
    if (!strcmp(s, "void")) return type_void();
    if (!strcmp(s, "double")) return type_float_basic(1);
    if (!strcmp(s, "float")) return type_float_basic(0);
    if (!strcmp(s, "unsigned long")) return type_basic(3, 1);
    if (!strcmp(s, "unsigned int")) return type_basic(2, 1);
    if (!strcmp(s, "void *")) return type_ptr(type_void());
    if (!strcmp(s, "char *")) return type_ptr(type_basic(0, 0));
    return type_basic(2, 0);
}
static int builtin_min_args(const BuiltinInfo *b) {
    if (strcmp(b->params, "") == 0) return 0;
    int c = 1; for (const char *p = b->params; *p; p++) if (*p == ',') c++;
    if (b->variadic) c--; /* ignore the comma before "..." */
    return c;
}
static int is_lvalue_kind(Expr *e) { return e->kind == EX_VAR || e->kind == EX_DEREF || e->kind == EX_INDEX || e->kind == EX_MEMBER; }
static int is_lvalue(Expr *e) { if (e->kind == EX_VAR) return e->var && e->var->type->kind != TY_ARRAY ? 1 : (e->var != NULL); return is_lvalue_kind(e); }
static int is_modifiable_lvalue(Expr *e) { if (!is_lvalue(e)) return 0; Type *t = e->type; return t && (t->kind == TY_INT || t->kind == TY_PTR || t->kind == TY_FLOAT); }
static Type *common_arith(Expr *a, Expr *b) { Type *r, *pa, *pb; type_usual(a->type, b->type, &r, &pa, &pb); return r; }

static Expr *make_binary(Parser *ps, int op, Expr *l, Expr *r, int line) {
    Type *lt = type_decay(l->type), *rt = type_decay(r->type);
    Expr *e = new_expr(EX_BINARY, NULL, line); e->op = op; e->l = l; e->r = r;
    switch (op) {
        case TK_PLUS:
            if (lt->kind == TY_PTR && rt->kind == TY_INT) { e->type = lt; break; }
            if (rt->kind == TY_PTR && lt->kind == TY_INT) { e->type = rt; break; }
            if (!type_is_arith(lt) || !type_is_arith(rt)) perr(ps, line, "运算符 + 的操作数类型无效");
            e->type = common_arith(l, r); break;
        case TK_MINUS:
            if (lt->kind == TY_PTR && rt->kind == TY_INT) { e->type = lt; break; }
            if (lt->kind == TY_PTR && rt->kind == TY_PTR) { e->type = type_basic(3, 0); break; }
            if (!type_is_arith(lt) || !type_is_arith(rt)) perr(ps, line, "运算符 - 的操作数类型无效");
            e->type = common_arith(l, r); break;
        case TK_STAR: case TK_SLASH:
            if (!type_is_arith(lt) || !type_is_arith(rt)) perr(ps, line, "算术运算符要求数值操作数");
            e->type = common_arith(l, r); break;
        case TK_PERCENT:
            if (lt->kind != TY_INT || rt->kind != TY_INT) perr(ps, line, "取模运算符要求整数操作数");
            e->type = common_arith(l, r); break;
        case TK_AMP: case TK_CARET: case TK_PIPE:
            if (lt->kind != TY_INT || rt->kind != TY_INT) perr(ps, line, "位运算符要求整数操作数");
            e->type = common_arith(l, r); break;
        case TK_SHL: case TK_SHR:
            if (lt->kind != TY_INT || rt->kind != TY_INT) perr(ps, line, "移位运算符要求整数操作数");
            e->type = type_promote(lt); break;
        case TK_EQ: case TK_NE: case TK_LT: case TK_LE: case TK_GT: case TK_GE:
            if (type_is_arith(lt) && type_is_arith(rt)) { /* ok */ }
            else if (!(lt->kind == TY_PTR || rt->kind == TY_PTR || lt->kind == TY_INT || rt->kind == TY_INT)) perr(ps, line, "比较运算的操作数无效");
            e->type = type_basic(2, 0); break;
        case TK_ANDAND: case TK_OROR:
            if (!type_is_scalar(lt) || !type_is_scalar(rt)) perr(ps, line, "逻辑运算符要求标量操作数");
            e->type = type_basic(2, 0); break;
        default: perr(ps, line, "未知二元运算符"); e->type = type_basic(2, 0);
    }
    return e;
}

static Expr *parse_primary(Parser *ps) {
    Token *t = tok(ps); int line = t->line;
    if (t->kind == TK_NUM && t->is_float) {
        advance(ps); Expr *e = new_expr(EX_INT, type_float_basic(t->is_long ? 0 : 1), line); e->fval = t->fval; return e;
    }
    if (t->kind == TK_NUM) {
        advance(ps); Expr *e = new_expr(EX_INT, NULL, line); e->uval = t->uval; e->ival = t->ival;
        e->lit_unsigned = t->is_unsigned; e->lit_long = t->is_long; e->lit_longlong = t->is_longlong;
        int lng = t->is_long || t->is_longlong; int uns = t->is_unsigned;
        if (t->uval > 9223372036854775807ULL) { uns = 1; lng = 1; }
        else if (!lng && !uns && t->ival > 2147483647LL) { lng = 1; e->lit_long = 1; }
        else if (uns && t->uval > 4294967295ULL) lng = 1;
        e->type = lng ? type_basic(3, uns) : type_basic(2, uns);
        return e;
    }
    if (t->kind == TK_CHAR) { advance(ps); Expr *e = new_expr(EX_CHAR, type_basic(2, 0), line); e->ival = t->ival; e->uval = t->uval; return e; }
    if (t->kind == TK_STR) {
        Buf b; buf_init(&b); int first_line = line;
        while (at(ps, TK_STR)) { Token *st = tok(ps); buf_putn(&b, st->sval, (size_t)st->slen); advance(ps); }
        int len = (int)b.len; char *s = buf_take(&b);
        Expr *e = new_expr(EX_STR, type_array(type_basic(0, 0), len + 1), first_line); e->name = s; e->slen = len; return e;
    }
    if (t->kind == TK_NULL) { advance(ps); Expr *e = new_expr(EX_NULL, type_ptr(type_void()), line); e->ival = 0; return e; }
    if (t->kind == TK_TRUE) { advance(ps); Expr *e = new_expr(EX_INT, type_basic(2, 0), line); e->ival = 1; e->uval = 1; return e; }
    if (t->kind == TK_FALSE) { advance(ps); Expr *e = new_expr(EX_INT, type_basic(2, 0), line); e->ival = 0; e->uval = 0; return e; }
    if (t->kind == TK_ID) {
        char *name = xstrdup(t->sval); advance(ps);
        Var *v = lookup_var(ps, name);
        if (!v) {
            if (at(ps, TK_LPAREN) || program_find_func(ps->p, name) || builtin_find(name)) {
                /* call target; resolved in parse_postfix */
                Expr *e = new_expr(EX_VAR, type_basic(2, 0), line); e->name = name; e->var = NULL; return e;
            }
            if (strcmp(name, "EOF") == 0) {
                /* EOF is a stdio macro, not a FlowC variable. Keep the token for preview/C text,
                 * report a blocking warning instead of an undeclared-identifier error. */
                err_warn_blocking(ps->errs, line, NULL, "EOF 常量暂不支持：已在流程图中保留为占位符并生成预览，解决前禁止运行 / 单步");
                Expr *e = new_expr(EX_VAR, type_basic(2, 0), line); e->name = name; e->var = NULL; return e;
            }
            perr(ps, line, "未声明的标识符：%s", name);
        }
        Expr *e = new_expr(EX_VAR, v->type, line); e->name = name; e->var = v; return e;
    }
    if (accept(ps, TK_LPAREN)) { Expr *e = parse_expression(ps); expect(ps, TK_RPAREN, "')'"); return e; }
    perr(ps, line, "语法错误：表达式中遇到意外的 '%s'", t->sval ? t->sval : tok_kind_text(t->kind));
    return NULL;
}

static Expr *parse_postfix(Parser *ps) {
    Expr *e = parse_primary(ps);
    for (;;) {
        int line = tok(ps)->line;
        if (at(ps, TK_LPAREN)) {
            if (e->kind != EX_VAR || e->var != NULL) perr(ps, line, "只有具名函数可以被调用（不支持函数指针）");
            char *name = e->name; e->name = NULL;
            advance(ps);
            Expr **args = NULL; int na = 0, cap = 0;
            if (!at(ps, TK_RPAREN)) {
                for (;;) {
                    Expr *a = parse_assignment(ps);
                    if (na >= cap) { cap = cap ? cap * 2 : 8; args = xrealloc(args, sizeof(Expr *) * (size_t)cap); }
                    args[na++] = a;
                    if (!accept(ps, TK_COMMA)) break;
                }
            }
            expect(ps, TK_RPAREN, "')'");
            const BuiltinInfo *bi = builtin_find(name); Func *fn = program_find_func(ps->p, name);
            Expr *ce = new_expr(EX_CALL, NULL, line); ce->name = name; ce->args = args; ce->nargs = na; ce->builtin_id = -1;
            if (bi) {
                int mn = builtin_min_args(bi);
                if ((bi->variadic && na < mn) || (!bi->variadic && na != mn)) perr(ps, line, "内建函数 %s 需要 %d 个参数，实际给了 %d 个", name, mn, na);
                ce->builtin_id = bi->id; ce->type = builtin_ret_type(bi->ret);
            } else if (fn) {
                if (na != fn->nparams) perr(ps, line, "函数 %s 需要 %d 个参数，实际给了 %d 个", name, fn->nparams, na);
                ce->callee = fn; ce->type = fn->ret;
            } else {
                /* Allow forward calls / library functions: register an implicit stub, resolved later. */
                fn = xcalloc(1, sizeof(Func)); fn->name = xstrdup(name); fn->ret = type_basic(2, 0); fn->line = line;
                fn->nparams = na; fn->params = xcalloc((size_t)(na > 0 ? na : 1), sizeof(Var *));
                for (int i = 0; i < na; i++) { Var *pv = xcalloc(1, sizeof(Var)); pv->name = xasprintf("__arg%d", i); pv->type = type_basic(2, 0); pv->storage = 1; fn->params[i] = pv; }
                fn->is_definition = 0; fn->is_lib = 1; /* implicit, resolved by libs or reported at compile */
                if (ps->p->nfuncs >= ps->p->funccap) { ps->p->funccap = ps->p->funccap ? ps->p->funccap * 2 : 16; ps->p->funcs = xrealloc(ps->p->funcs, sizeof(Func *) * (size_t)ps->p->funccap); }
                fn->index = ps->p->nfuncs; ps->p->funcs[ps->p->nfuncs++] = fn;
                ce->callee = fn; ce->type = fn->ret;
            }
            e = ce; continue;
        }
        if (accept(ps, TK_LBRACKET)) {
            Expr *idx = parse_expression(ps); expect(ps, TK_RBRACKET, "']'");
            Type *bt = e->type;
            if (bt->kind == TY_ARRAY) { Expr *ie = new_expr(EX_INDEX, bt->base, line); ie->l = e; ie->r = idx; e = ie; }
            else if (bt->kind == TY_PTR) { if (bt->base->kind == TY_VOID) perr(ps, line, "不能对 void* 下标访问"); Expr *ie = new_expr(EX_INDEX, bt->base, line); ie->l = e; ie->r = idx; e = ie; }
            else perr(ps, line, "下标运算需要数组或指针");
            continue;
        }
        if (at(ps, TK_DOT) || at(ps, TK_ARROW)) {
            int arrow = at(ps, TK_ARROW); advance(ps);
            if (!at(ps, TK_ID)) perr(ps, line, "成员访问缺少成员名");
            char *mn = xstrdup(tok(ps)->sval); advance(ps);
            Type *bt = e->type; StructDef *sd = NULL;
            if (arrow) { if (bt->kind != TY_PTR || bt->base->kind != TY_STRUCT) perr(ps, line, "-> 左侧必须是指向 struct 的指针"); sd = bt->base->sdef; }
            else { if (bt->kind != TY_STRUCT) perr(ps, line, ". 左侧必须是 struct 表达式"); sd = bt->sdef; }
            if (!sd || !sd->complete) perr(ps, line, "成员访问的 struct 不完整");
            Member *m = struct_member(sd, mn); if (!m) perr(ps, line, "struct %s 没有成员 %s", sd->tag, mn);
            Expr *me = new_expr(EX_MEMBER, m->type, line); me->l = e; me->member = mn; me->is_arrow = arrow; e = me; continue;
        }
        if (at(ps, TK_PLUSPLUS) || at(ps, TK_MINUSMINUS)) {
            int isinc = at(ps, TK_PLUSPLUS); advance(ps);
            if (!is_modifiable_lvalue(e)) perr(ps, line, "++/-- 需要可修改的标量左值");
            Expr *pe = new_expr(EX_POSTFIX, e->type, line); pe->op = isinc ? UOP_POSTINC : UOP_POSTDEC; pe->l = e; e = pe; continue;
        }
        break;
    }
    return e;
}

static Expr *parse_unary(Parser *ps) {
    Token *t = tok(ps); int line = t->line;
    if (at(ps, TK_PLUSPLUS) || at(ps, TK_MINUSMINUS)) {
        int isinc = at(ps, TK_PLUSPLUS); advance(ps); Expr *o = parse_unary(ps);
        if (!is_modifiable_lvalue(o)) perr(ps, line, "++/-- 需要可修改的标量左值");
        Expr *e = new_expr(EX_UNARY, o->type, line); e->op = isinc ? UOP_PREINC : UOP_PREDEC; e->l = o; return e;
    }
    if (at(ps, TK_PLUS) || at(ps, TK_MINUS) || at(ps, TK_BANG) || at(ps, TK_TILDE)) {
        int k = cur(ps); advance(ps); Expr *o = parse_unary(ps);
        Type *ot = type_decay(o->type);
        if (k == TK_BANG) { if (!(ot->kind == TY_INT || ot->kind == TY_PTR || ot->kind == TY_FLOAT)) perr(ps, line, "! 需要标量操作数"); Expr *e = new_expr(EX_UNARY, type_basic(2, 0), line); e->op = UOP_NOT; e->l = o; return e; }
        if (k == TK_TILDE) { if (ot->kind != TY_INT) perr(ps, line, "~ 需要整数操作数"); }
        else if (!type_is_arith(ot)) perr(ps, line, "一元 +/- 需要数值操作数");
        Expr *e = new_expr(EX_UNARY, type_promote(ot), line); e->op = k == TK_PLUS ? UOP_PLUS : k == TK_MINUS ? UOP_MINUS : UOP_BNOT; e->l = o; return e;
    }
    if (at(ps, TK_AMP)) {
        advance(ps); Expr *o = parse_unary(ps);
        if (!is_lvalue(o) || o->kind == EX_VAR && !o->var) perr(ps, line, "& 需要左值");
        Expr *e = new_expr(EX_ADDR, type_ptr(o->type), line); e->l = o; return e;
    }
    if (at(ps, TK_STAR)) {
        advance(ps); Expr *o = parse_unary(ps); Type *ot = type_decay(o->type);
        if (ot->kind != TY_PTR) perr(ps, line, "解引用 * 需要指针操作数");
        if (ot->base->kind == TY_VOID) perr(ps, line, "不能解引用 void*");
        Expr *e = new_expr(EX_DEREF, ot->base, line); e->l = o; return e;
    }
    if (at(ps, TK_SIZEOF)) {
        advance(ps);
        if (at(ps, TK_LPAREN) && (ps->t[ps->pos + 1].kind == TK_INT || ps->t[ps->pos + 1].kind == TK_CHAR_KW || ps->t[ps->pos + 1].kind == TK_VOID || ps->t[ps->pos + 1].kind == TK_SHORT || ps->t[ps->pos + 1].kind == TK_LONG || ps->t[ps->pos + 1].kind == TK_UNSIGNED || ps->t[ps->pos + 1].kind == TK_SIGNED || ps->t[ps->pos + 1].kind == TK_FLOAT || ps->t[ps->pos + 1].kind == TK_DOUBLE || ps->t[ps->pos + 1].kind == TK_STRUCT || ps->t[ps->pos + 1].kind == TK_CONST || (ps->t[ps->pos + 1].kind == TK_ID && program_find_typedef(ps->p, ps->t[ps->pos + 1].sval)))) {
            advance(ps); int td = 0, st = 0, ex = 0; Type *base = parse_declspec(ps, &td, &st, &ex);
            Type *ty = base; int stars = parse_stars(ps); for (int i = 0; i < stars; i++) ty = type_ptr(ty);
            if (at(ps, TK_LBRACKET)) { /* sizeof(int[5]) rare: parse dims */
                int dims[16], nd = 0; while (accept(ps, TK_LBRACKET)) { int64_t ln = 0; Expr *le = parse_assignment(ps); if (!eval_const_expr(le, &ln)) perr(ps, line, "sizeof 数组长度必须为常量"); dims[nd++] = (int)ln; expect(ps, TK_RBRACKET, "']'"); }
                for (int i = nd - 1; i >= 0; i--) ty = type_array(ty, dims[i]);
            }
            expect(ps, TK_RPAREN, "')'"); Expr *e = new_expr(EX_SIZEOF_TYPE, type_basic(3, 1), line); e->cast_type = ty; return e;
        }
        Expr *o = parse_unary(ps); if (!o->type) perr(ps, line, "无法对未知类型使用 sizeof");
        Expr *e = new_expr(EX_SIZEOF_EXPR, type_basic(3, 1), line); e->l = o; return e;
    }
    if (at(ps, TK_LPAREN) && (ps->t[ps->pos + 1].kind == TK_INT || ps->t[ps->pos + 1].kind == TK_CHAR_KW || ps->t[ps->pos + 1].kind == TK_VOID || ps->t[ps->pos + 1].kind == TK_SHORT || ps->t[ps->pos + 1].kind == TK_LONG || ps->t[ps->pos + 1].kind == TK_UNSIGNED || ps->t[ps->pos + 1].kind == TK_SIGNED || ps->t[ps->pos + 1].kind == TK_FLOAT || ps->t[ps->pos + 1].kind == TK_DOUBLE || ps->t[ps->pos + 1].kind == TK_STRUCT || ps->t[ps->pos + 1].kind == TK_CONST || (ps->t[ps->pos + 1].kind == TK_ID && program_find_typedef(ps->p, ps->t[ps->pos + 1].sval)))) {
        advance(ps); int td = 0, st = 0, ex = 0; Type *ty = parse_declspec(ps, &td, &st, &ex); int stars = parse_stars(ps); for (int i = 0; i < stars; i++) ty = type_ptr(ty);
        expect(ps, TK_RPAREN, "')'"); Expr *o = parse_unary(ps);
        if (ty->kind == TY_STRUCT || ty->kind == TY_ARRAY) perr(ps, line, "不支持 cast 到 struct/数组类型");
        Expr *e = new_expr(EX_CAST, ty, line); e->cast_type = ty; e->l = o; return e;
    }
    return parse_postfix(ps);
}

static Expr *parse_mul(Parser *ps) {
    Expr *e = parse_unary(ps);
    while (at(ps, TK_STAR) || at(ps, TK_SLASH) || at(ps, TK_PERCENT)) { int op = cur(ps); int line = tok(ps)->line; advance(ps); Expr *r = parse_unary(ps); e = make_binary(ps, op, e, r, line); }
    return e;
}
static Expr *parse_add(Parser *ps) {
    Expr *e = parse_mul(ps);
    while (at(ps, TK_PLUS) || at(ps, TK_MINUS)) { int op = cur(ps); int line = tok(ps)->line; advance(ps); Expr *r = parse_mul(ps); e = make_binary(ps, op, e, r, line); }
    return e;
}
static Expr *parse_shift(Parser *ps) {
    Expr *e = parse_add(ps);
    while (at(ps, TK_SHL) || at(ps, TK_SHR)) { int op = cur(ps); int line = tok(ps)->line; advance(ps); Expr *r = parse_add(ps); e = make_binary(ps, op, e, r, line); }
    return e;
}
static Expr *parse_rel(Parser *ps) {
    Expr *e = parse_shift(ps);
    while (at(ps, TK_LT) || at(ps, TK_LE) || at(ps, TK_GT) || at(ps, TK_GE)) { int op = cur(ps); int line = tok(ps)->line; advance(ps); Expr *r = parse_shift(ps); e = make_binary(ps, op, e, r, line); }
    return e;
}
static Expr *parse_eq(Parser *ps) {
    Expr *e = parse_rel(ps);
    while (at(ps, TK_EQ) || at(ps, TK_NE)) { int op = cur(ps); int line = tok(ps)->line; advance(ps); Expr *r = parse_rel(ps); e = make_binary(ps, op, e, r, line); }
    return e;
}
static Expr *parse_bitand(Parser *ps) { Expr *e = parse_eq(ps); while (at(ps, TK_AMP)) { int line = tok(ps)->line; advance(ps); Expr *r = parse_eq(ps); e = make_binary(ps, TK_AMP, e, r, line); } return e; }
static Expr *parse_bitxor(Parser *ps) { Expr *e = parse_bitand(ps); while (at(ps, TK_CARET)) { int line = tok(ps)->line; advance(ps); Expr *r = parse_bitand(ps); e = make_binary(ps, TK_CARET, e, r, line); } return e; }
static Expr *parse_bitor(Parser *ps) { Expr *e = parse_bitxor(ps); while (at(ps, TK_PIPE)) { int line = tok(ps)->line; advance(ps); Expr *r = parse_bitxor(ps); e = make_binary(ps, TK_PIPE, e, r, line); } return e; }
static Expr *parse_logand(Parser *ps) { Expr *e = parse_bitor(ps); while (at(ps, TK_ANDAND)) { int line = tok(ps)->line; advance(ps); Expr *r = parse_bitor(ps); e = make_binary(ps, TK_ANDAND, e, r, line); } return e; }
static Expr *parse_logor(Parser *ps) { Expr *e = parse_logand(ps); while (at(ps, TK_OROR)) { int line = tok(ps)->line; advance(ps); Expr *r = parse_logand(ps); e = make_binary(ps, TK_OROR, e, r, line); } return e; }

static Expr *parse_conditional(Parser *ps) {
    Expr *c = parse_logor(ps);
    if (accept(ps, TK_QUESTION)) {
        int line = tok(ps)->line; Expr *a = parse_expression(ps); expect(ps, TK_COLON, "':'"); Expr *b = parse_conditional(ps);
        Expr *e = new_expr(EX_TERNARY, NULL, line); e->l = c; e->r = a; e->third = b;
        Type *at = type_decay(a->type), *bt = type_decay(b->type), *r = NULL;
        if (type_is_arith(at) && type_is_arith(bt)) r = common_arith(a, b);
        else if (at->kind == TY_PTR) r = at; else if (bt->kind == TY_PTR) r = bt; else if (c->type->kind == TY_VOID || at->kind == TY_VOID || bt->kind == TY_VOID) r = type_void();
        else if (at->kind == TY_STRUCT && type_equal(at, bt)) r = at; else r = at;
        e->type = r; return e;
    }
    return c;
}
static int assign_op_from_tok(TokKind k) {
    switch (k) { case TK_ASSIGN: return AOP_ASSIGN; case TK_PLUSEQ: return AOP_ADD; case TK_MINUSEQ: return AOP_SUB; case TK_STAREQ: return AOP_MUL; case TK_SLASHEQ: return AOP_DIV; case TK_PERCENTEQ: return AOP_MOD; case TK_AMPEQ: return AOP_AND; case TK_PIPEEQ: return AOP_OR; case TK_CARETEQ: return AOP_XOR; case TK_SHLEQ: return AOP_SHL; case TK_SHREQ: return AOP_SHR; default: return -1; }
}
static Expr *parse_assignment(Parser *ps) {
    Expr *l = parse_conditional(ps);
    while (assign_op_from_tok(cur(ps)) >= 0) {
        int line = tok(ps)->line; int op = assign_op_from_tok(cur(ps)); advance(ps);
        if (!is_lvalue(l) || l->type->kind == TY_ARRAY) perr(ps, line, "赋值左侧必须是可修改的左值");
        Expr *r = parse_assignment(ps);
        Expr *e = new_expr(EX_ASSIGN, l->type, line); e->op = op; e->l = l; e->r = r;
        l = e;
    }
    return l;
}
static Expr *parse_expression(Parser *ps) {
    Expr *e = parse_assignment(ps);
    while (accept(ps, TK_COMMA)) { int line = tok(ps)->line; Expr *r = parse_assignment(ps); Expr *c = new_expr(EX_COMMA, r->type, line); c->l = e; c->r = r; e = c; }
    return e;
}
static Expr *parse_initializer(Parser *ps) {
    if (accept(ps, TK_LBRACE)) {
        int line = tok(ps)->line; Expr *e = new_expr(EX_INIT_LIST, NULL, line); int cap = 0;
        while (!at(ps, TK_RBRACE)) {
            if (at(ps, TK_DOT)) perr(ps, tok(ps)->line, "暂不支持 designated initializer（P1）");
            Expr *it = parse_initializer(ps);
            if (e->nitems >= cap) { cap = cap ? cap * 2 : 8; e->items = xrealloc(e->items, sizeof(Expr *) * (size_t)cap); }
            e->items[e->nitems++] = it;
            if (!accept(ps, TK_COMMA)) break;
        }
        expect(ps, TK_RBRACE, "'}'"); return e;
    }
    return parse_assignment(ps);
}

/* ---------- declarations & statements ---------- */
static int init_is_const(Expr *e) {
    if (!e) return 1;
    if (e->kind == EX_INIT_LIST) { for (int i = 0; i < e->nitems; i++) if (!init_is_const(e->items[i])) return 0; return 1; }
    if (e->kind == EX_STR || e->kind == EX_NULL) return 1;
    int64_t v; return eval_const_expr(e, &v);
}

static Stmt *parse_local_declaration(Parser *ps, int is_for_init, int consume_semi) {
    int line = tok(ps)->line;
    int td = 0, st = 0, ex = 0; Type *base = parse_declspec(ps, &td, &st, &ex);
    if (td) {
        /* local typedef: register type(s) */
        for (;;) { char *nm = NULL; Type *vt = NULL; int isf = 0; parse_declarator(ps, base, &nm, 0, &vt, &isf, NULL, NULL); if (isf) perr(ps, line, "typedef 不能用于函数"); program_add_typedef(ps->p, nm, vt); free(nm); if (!accept(ps, TK_COMMA)) break; }
        expect(ps, TK_SEMI, "';'");
        Stmt *s = new_stmt(ST_EMPTY, line); return s;
    }
    if (ex) perr(ps, line, "暂不支持 extern 局部声明");
    if (at(ps, TK_SEMI)) { advance(ps); Stmt *s = new_stmt(ST_EMPTY, line); return s; }
    Stmt *s = new_stmt(ST_DECL, line); int cap = 0;
    for (;;) {
        char *nm = NULL; Type *vt = NULL; int isf = 0; parse_declarator(ps, base, &nm, 0, &vt, &isf, NULL, NULL);
        if (isf) perr(ps, line, "函数定义不能嵌套在函数内部");
        int is_static_local = (st && !is_for_init);
        int storage = is_static_local ? 3 : 0;
        /* create variable before initializer to allow comma-list references */
        Var *v = xcalloc(1, sizeof(Var)); v->init_gid = -1; v->name = xstrdup(nm); v->type = vt; v->storage = storage; v->line = line; v->owner = ps->fn; v->is_for_init = is_for_init;
        /* duplicate check early using declare-like logic */
        if (!is_for_init) { for (Scope *sc = ps->scope; sc; sc = sc->parent) for (int i = 0; i < sc->n; i++) if (strcmp(sc->vars[i]->name, nm) == 0) perr(ps, line, "变量重复定义：%s（同一函数内不允许同名遮蔽）", nm); }
        else { for (int i = 0; ps->scope && i < ps->scope->n; i++) if (strcmp(ps->scope->vars[i]->name, nm) == 0) perr(ps, line, "变量重复定义：%s", nm); }
        func_add_var(ps->fn, v);
        if (!is_for_init) { Func *f = ps->fn; if (f->ndecl_order >= f->decl_cap) { f->decl_cap = f->decl_cap ? f->decl_cap * 2 : 16; f->decl_order = xrealloc(f->decl_order, sizeof(Var *) * (size_t)f->decl_cap); } f->decl_order[f->ndecl_order++] = v; }
        if (is_static_local) program_add_global(ps->p, v);
        scope_add(ps->scope, v);
        if (accept(ps, TK_ASSIGN)) {
            Expr *init = parse_initializer(ps);
            if (vt->kind == TY_ARRAY && vt->len == 0) {
                if (init->kind == EX_INIT_LIST) { vt->len = init->nitems; vt->size = vt->base->size * vt->len; }
                else if (init->kind == EX_STR && vt->base->kind == TY_INT && vt->base->bits == 8) { vt->len = init->slen + 1; vt->size = vt->len; }
                else perr(ps, line, "无法推断数组 %s 的长度", nm);
            }
            v->init = init;
            v->init_hoisted = (!is_for_init && storage == 3) ? 1 : ((!is_for_init && ps->block_depth == 0 && init_is_const(init)) ? 1 : 0);
        } else if (vt->kind == TY_ARRAY && vt->len == 0) perr(ps, line, "数组 %s 缺少长度", nm);
        if (vt->kind == TY_VOID) perr(ps, line, "变量 %s 不能是 void 类型", nm);
        if (vt->kind == TY_STRUCT && (!vt->sdef || !vt->sdef->complete)) perr(ps, line, "struct %s 尚未定义完整", vt->sdef ? vt->sdef->tag : "?");
        if (!is_for_init) { if (s->ndecls >= cap) { cap = cap ? cap * 2 : 8; s->decls = xrealloc(s->decls, sizeof(Var *) * (size_t)cap); } s->decls[s->ndecls++] = v; }
        else { if (s->ndecls >= cap) { cap = cap ? cap * 2 : 8; s->decls = xrealloc(s->decls, sizeof(Var *) * (size_t)cap); } s->decls[s->ndecls++] = v; }
        free(nm);
        if (!accept(ps, TK_COMMA)) break;
    }
    if (consume_semi) expect(ps, TK_SEMI, "';'"); else expect(ps, TK_SEMI, "';'");
    return s;
}

static Stmt *parse_compound(Parser *ps, int new_scope) {
    int line = tok(ps)->line; expect(ps, TK_LBRACE, "'{'");
    if (new_scope) { push_scope(ps); ps->block_depth++; }
    Stmt *blk = new_stmt(ST_BLOCK, line); Stmt *head = NULL, *tail = NULL;
    while (!at(ps, TK_RBRACE)) {
        if (at(ps, TK_EOF)) perr(ps, line, "缺少与 { 匹配的 }");
        Stmt *s = parse_statement(ps);
        if (!s) continue;
        s->next = NULL; if (tail) tail->next = s; else head = s; tail = s;
    }
    advance(ps);
    if (new_scope) { ps->block_depth--; pop_scope(ps); }
    blk->list = head; return blk;
}

static Stmt *parse_statement_core(Parser *ps) {
    Token *t = tok(ps); int line = t->line;
    TokKind k = cur(ps);
    if (k == TK_LBRACE) return parse_compound(ps, 1);
    if (k == TK_SEMI) { advance(ps); return new_stmt(ST_EMPTY, line); }
    if (k == TK_IF) {
        advance(ps); expect(ps, TK_LPAREN, "'('"); char *rawCond = NULL; Expr *c = parse_if_condition(ps, &rawCond);
        Stmt *s = new_stmt(ST_IF, line); s->cond = c; s->raw_cond = rawCond; s->body = parse_statement(ps); if (accept(ps, TK_ELSE)) s->else_s = parse_statement(ps); return s;
    }
    if (k == TK_WHILE) {
        advance(ps); expect(ps, TK_LPAREN, "'('"); Expr *c = parse_expression(ps); expect(ps, TK_RPAREN, "')'");
        Stmt *s = new_stmt(ST_WHILE, line); s->cond = c; s->body = parse_statement(ps); return s;
    }
    if (k == TK_DO) {
        advance(ps); Stmt *s = new_stmt(ST_DOWHILE, line); s->body = parse_statement(ps);
        expect(ps, TK_WHILE, "'while'"); expect(ps, TK_LPAREN, "'('"); s->cond = parse_expression(ps); expect(ps, TK_RPAREN, "')'"); expect(ps, TK_SEMI, "';'"); return s;
    }
    if (k == TK_FOR) {
        advance(ps); expect(ps, TK_LPAREN, "'('"); Stmt *s = new_stmt(ST_FOR, line);
        push_scope(ps);
        if (at(ps, TK_SEMI)) { advance(ps); }
        else if (at(ps, TK_INT) || at(ps, TK_CHAR_KW) || at(ps, TK_FLOAT) || at(ps, TK_DOUBLE) || at(ps, TK_SHORT) || at(ps, TK_LONG) || at(ps, TK_UNSIGNED) || at(ps, TK_SIGNED) || at(ps, TK_STRUCT) || at(ps, TK_CONST) || at(ps, TK_STATIC) || at(ps, TK_TYPEDEF) || (at(ps, TK_ID) && (program_find_typedef(ps->p, tok(ps)->sval) || strcmp(tok(ps)->sval, "FILE") == 0))) {
            Stmt *d = parse_local_declaration(ps, 1, 1);
            s->init_decls = d->decls; s->ninit_decls = d->ndecls; free(d);
        } else { s->expr = parse_expression(ps); expect(ps, TK_SEMI, "';'"); }
        if (!at(ps, TK_SEMI)) s->cond = parse_expression(ps); expect(ps, TK_SEMI, "';'");
        if (!at(ps, TK_RPAREN)) s->step = parse_expression(ps); expect(ps, TK_RPAREN, "')'");
        s->body = parse_statement(ps);
        pop_scope(ps);
        return s;
    }
    if (k == TK_BREAK) { advance(ps); expect(ps, TK_SEMI, "';'"); return new_stmt(ST_BREAK, line); }
    if (k == TK_CONTINUE) { advance(ps); expect(ps, TK_SEMI, "';'"); return new_stmt(ST_CONTINUE, line); }
    if (k == TK_RETURN) { advance(ps); Stmt *s = new_stmt(ST_RETURN, line); if (!at(ps, TK_SEMI)) s->expr = parse_expression(ps); expect(ps, TK_SEMI, "';'"); return s; }
    if (k == TK_SWITCH || k == TK_CASE || k == TK_DEFAULT || k == TK_GOTO) perr(ps, line, "不支持 %s（本语言仅支持结构化语句，无 goto/switch）", tok_kind_text(k));
    if (k == TK_ID && ps->pos + 1 < ps->n && ps->t[ps->pos + 1].kind == TK_COLON) perr(ps, line, "暂不支持标签语句 %s:（流程图保留为 process，不能跳转执行）", tok(ps)->sval ? tok(ps)->sval : "label");
        if (k == TK_INT || k == TK_CHAR_KW || k == TK_VOID || k == TK_SHORT || k == TK_LONG || k == TK_UNSIGNED || k == TK_SIGNED || k == TK_FLOAT || k == TK_DOUBLE || k == TK_STRUCT || k == TK_CONST || k == TK_STATIC || k == TK_TYPEDEF || k == TK_VOLATILE || k == TK_UNION || k == TK_ENUM || (k == TK_ID && (program_find_typedef(ps->p, tok(ps)->sval) || strcmp(tok(ps)->sval, "FILE") == 0))) {
        return parse_local_declaration(ps, 0, 1);
    }
    Expr *e = parse_expression(ps); expect(ps, TK_SEMI, "';'");
    Stmt *s = new_stmt(ST_EXPR, line); s->expr = e; return s;
}

/** End index (exclusive) of the opaque unit starting at token `start`. Compound unsupported
 * statements such as switch/union consume their balanced braces; simple ones end at ';' or a
 * case/default/label colon. Scanning is token based, so braces inside strings cannot confuse it. */
static int opaque_statement_end(Parser *ps, int start) {
    int par = 0, bracket = 0, brace = 0;
    TokKind first = ps->t[start].kind;
    for (int i = start; i < ps->n; i++) {
        TokKind k = ps->t[i].kind;
        if (k == TK_EOF) return i;
        if (k == TK_LPAREN) { par++; continue; }
        if (k == TK_RPAREN) { if (par > 0) par--; continue; }
        if (k == TK_LBRACKET) { bracket++; continue; }
        if (k == TK_RBRACKET) { if (bracket > 0) bracket--; continue; }
        if (k == TK_LBRACE) { brace++; continue; }
        if (k == TK_RBRACE) {
            if (brace == 0) return i;
            brace--;
            if (brace == 0 && par == 0 && bracket == 0) {
                int j = i + 1;
                if (j < ps->n && ps->t[j].kind == TK_SEMI) j++;
                return j;
            }
            continue;
        }
        if (par == 0 && bracket == 0 && brace == 0) {
            if (k == TK_SEMI) return i + 1;
            if (k == TK_COLON && ((first == TK_CASE || first == TK_DEFAULT) || i == start + 1)) return i + 1;
        }
    }
    return ps->n > start ? ps->n - 1 : start;
}

static int raw_tokens_space(Token *prev, Token *cur) {
    if (cur->kind == TK_SEMI || cur->kind == TK_COMMA || cur->kind == TK_RPAREN || cur->kind == TK_RBRACKET || cur->kind == TK_DOT || cur->kind == TK_ARROW || cur->kind == TK_COLON) return 0;
    if (prev->kind == TK_LPAREN || prev->kind == TK_LBRACKET || prev->kind == TK_DOT || prev->kind == TK_ARROW || prev->kind == TK_TILDE || prev->kind == TK_BANG) return 0;
    return 1;
}

static char *opaque_text(Parser *ps, int start, int end) {
    Buf b; buf_init(&b);
    for (int i = start; i < end; i++) {
        Token *t = &ps->t[i];
        if (i > start && raw_tokens_space(&ps->t[i - 1], t)) buf_putc(&b, ' ');
        const char *spell = t->text ? t->text : (t->kind == TK_ID ? t->sval : NULL);
        if (spell) buf_puts(&b, spell);
    }
    char *raw = buf_take(&b);
    /* Opaque process text stays on one readable line in node layout. */
    for (char *q = raw; *q; q++) if (*q == '\n' || *q == '\r' || *q == '\t') *q = ' ';
    return raw;
}

/** Function-body statements are recovered independently. If structured parsing rejects a
 * statement (unsupported syntax or an unrepresentable construct), downgrade that error to a
 * warning and emit the statement's original tokens as one opaque process node. Nested recoveries
 * preserve surrounding supported if/loop structure whenever possible. */
static Stmt *parse_statement(Parser *ps) {
    int start = ps->pos, err_start = ps->errs->n, line = ps->t[start].line;
    jmp_buf saved; memcpy(saved, ps->jb, sizeof(jmp_buf));
    if (setjmp(ps->jb) == 0) {
        Stmt *s = parse_statement_core(ps);
        memcpy(ps->jb, saved, sizeof(jmp_buf));
        return s;
    }
    memcpy(ps->jb, saved, sizeof(jmp_buf));
    /* Only genuine "unsupported language feature" errors are recoverable. Undeclared names,
     * duplicate declarations, wrong member/operand types, missing semicolons and other ordinary
     * semantic/syntax mistakes must remain hard errors and must not update the flowchart. */
    for (int i = err_start; i < ps->errs->n; i++)
        if (!ps->errs->items[i].warning && !strstr(ps->errs->items[i].msg, "不支持")) longjmp(ps->jb, 1);
    int downgraded = 0;
    for (int i = err_start; i < ps->errs->n; i++) {
        FlowError *e = &ps->errs->items[i];
        if (e->warning) continue;
        e->warning = 1; ps->errs->warnings++;
        char *old = e->msg;
        e->msg = xasprintf("已将不支持的语句原样放入 process 节点：%s", old);
        free(old); downgraded = 1;
    }
    if (!downgraded) err_warn(ps->errs, line, NULL, "已将不支持的语句原样放入 process 节点");
    int end = opaque_statement_end(ps, start);
    if (end <= start) end = start + 1;
    if (end > ps->n - 1) end = ps->n - 1;
    Stmt *s = new_stmt(ST_OPAQUE, line);
    s->raw = opaque_text(ps, start, end);
    ps->pos = end;
    return s;
}

/** Parse an if condition optimistically. If its expression uses unsupported identifiers/syntax,
 * keep the raw condition string (so the node still renders as a real diamond) and continue with
 * the body and else branch as normal structured statements. */
static Expr *parse_if_condition(Parser *ps, char **raw_out) {
    int start = ps->pos, err_start = ps->errs->n;
    jmp_buf saved; memcpy(saved, ps->jb, sizeof(jmp_buf));
    if (setjmp(ps->jb) == 0) {
        Expr *e = parse_expression(ps); expect(ps, TK_RPAREN, "')'");
        memcpy(ps->jb, saved, sizeof(jmp_buf));
        *raw_out = NULL; return e;
    }
    memcpy(ps->jb, saved, sizeof(jmp_buf));
    for (int i = err_start; i < ps->errs->n; i++)
        if (!ps->errs->items[i].warning && !strstr(ps->errs->items[i].msg, "不支持")) longjmp(ps->jb, 1);
    int downgraded = 0;
    for (int i = err_start; i < ps->errs->n; i++) {
        FlowError *e = &ps->errs->items[i];
        if (e->warning) continue;
        e->warning = 1; ps->errs->warnings++;
        char *old = e->msg;
        e->msg = xasprintf("if 条件暂不支持，已保留原条件并继续展开分支：%s", old);
        free(old); downgraded = 1;
    }
    if (!downgraded) err_warn(ps->errs, ps->t[start].line, NULL, "if 条件暂不支持，已保留原条件并继续展开分支");
    int i = start, depth = 0;
    for (; i < ps->n; i++) {
        TokKind k = ps->t[i].kind;
        if (k == TK_EOF) break;
        if (k == TK_LPAREN) depth++;
        else if (k == TK_RPAREN) { if (depth == 0) break; depth--; }
    }
    *raw_out = opaque_text(ps, start, i);
    ps->pos = (i < ps->n && ps->t[i].kind == TK_RPAREN) ? i + 1 : i;
    return NULL;
}

/* ---------- top-level ---------- */
static Func *ensure_func(Parser *ps, const char *name, Type *ret, Var **params, int np, int line, int *is_new) {
    Func *fn = program_find_func(ps->p, name);
    if (fn) { *is_new = 0; fn->ret = ret; fn->is_lib = 0; /* params replaced by caller */ return fn; }
    fn = xcalloc(1, sizeof(Func)); fn->name = xstrdup(name); fn->ret = ret; fn->line = line; fn->start_gid = -1; fn->end_gid = -1;
    if (ps->p->nfuncs >= ps->p->funccap) { ps->p->funccap = ps->p->funccap ? ps->p->funccap * 2 : 16; ps->p->funcs = xrealloc(ps->p->funcs, sizeof(Func *) * (size_t)ps->p->funccap); }
    fn->index = ps->p->nfuncs; ps->p->funcs[ps->p->nfuncs++] = fn; *is_new = 1; return fn;
}
static void set_func_params(Func *fn, Var **params, int np) {
    fn->params = xcalloc((size_t)(np > 0 ? np : 1), sizeof(Var *)); fn->nparams = np;
    for (int i = 0; i < np; i++) fn->params[i] = params[i];
}
static void parse_function_definition(Parser *ps, Func *fn, Var **params, int np) {
    if (fn->is_definition) perr(ps, fn->line, "函数 %s 重复定义", fn->name);
    fn->is_definition = 1; set_func_params(fn, params, np);
    for (int i = 0; i < np; i++) { params[i]->owner = fn; params[i]->storage = 1; params[i]->id = i; }
    /* reset vars to params only */
    fn->nvars = 0; fn->ndecl_order = 0;
    for (int i = 0; i < np; i++) func_add_var(fn, params[i]);
    ps->fn = fn; ps->scope = NULL; push_scope(ps);
    for (int i = 0; i < np; i++) {
        for (int j = 0; j < i; j++) if (strcmp(params[j]->name, params[i]->name) == 0) perr(ps, params[i]->line, "参数名重复：%s", params[i]->name);
        scope_add(ps->scope, params[i]);
    }
    fn->body = parse_compound(ps, 0);
    pop_scope(ps); ps->fn = NULL; ps->scope = NULL;
}
static void parse_top_level(Parser *ps) {
    while (!at(ps, TK_EOF)) {
        int line = tok(ps)->line;
        int td = 0, st = 0, ex = 0; Type *base = parse_declspec(ps, &td, &st, &ex);
        if (accept(ps, TK_SEMI)) { if (!(base->kind == TY_STRUCT)) { /* harmless empty decl */ } continue; }
        for (;;) {
            char *name = NULL; Type *vt = NULL; int isf = 0; Var **params = NULL; int np = 0;
            parse_declarator(ps, base, &name, 0, &vt, &isf, &params, &np);
            if (isf) {
                int is_new = 0; Func *fn = ensure_func(ps, name, vt, params, np, line, &is_new);
                if (!is_new && fn->is_definition) perr(ps, line, "函数 %s 重复定义", name);
                if (!is_new && (fn->nparams != np)) perr(ps, line, "函数 %s 的原型与先前声明参数个数不一致", name);
                if (td) perr(ps, line, "typedef 不能用于函数");
                if (at(ps, TK_LBRACE)) {
                    parse_function_definition(ps, fn, params, np); free(name);
                    break; /* function definition ends declaration */
                } else {
                    if (is_new || !fn->is_definition) { fn->ret = vt; set_func_params(fn, params, np); }
                    if (accept(ps, TK_SEMI)) break;
                    if (!accept(ps, TK_COMMA)) { expect(ps, TK_SEMI, "';'"); break; }
                    free(name); continue;
                }
            }
            if (td) { if (ex) perr(ps, line, "typedef 与 extern 冲突"); program_add_typedef(ps->p, name, vt); free(name); if (!accept(ps, TK_COMMA)) { expect(ps, TK_SEMI, "';'"); break; } continue; }
            if (vt->kind == TY_ARRAY && vt->len == 0 && !at(ps, TK_ASSIGN)) perr(ps, line, "全局数组 %s 缺少长度", name);
            /* add global variable before initializer */
            Var *v = xcalloc(1, sizeof(Var)); v->name = xstrdup(name); v->type = vt; v->storage = 2; v->line = line; v->owner = NULL;
            for (int i = 0; i < ps->p->nglobals; i++) if (strcmp(ps->p->globals[i]->name, name) == 0) perr(ps, line, "全局变量重复定义：%s", name);
            program_add_global(ps->p, v);
            if (accept(ps, TK_ASSIGN)) {
                Expr *init = parse_initializer(ps);
                if (vt->kind == TY_ARRAY && vt->len == 0) {
                    if (init->kind == EX_INIT_LIST) { vt->len = init->nitems; vt->size = vt->base->size * vt->len; }
                    else if (init->kind == EX_STR && vt->base->kind == TY_INT && vt->base->bits == 8) { vt->len = init->slen + 1; vt->size = vt->len; }
                    else perr(ps, line, "无法推断全局数组 %s 的长度", name);
                }
                v->init = init;
            }
            if (vt->kind == TY_VOID) perr(ps, line, "变量 %s 不能是 void 类型", name);
            if (vt->kind == TY_STRUCT && (!vt->sdef || !vt->sdef->complete)) perr(ps, line, "struct %s 尚未定义完整", vt->sdef ? vt->sdef->tag : "?");
            free(name);
            if (!accept(ps, TK_COMMA)) { expect(ps, TK_SEMI, "';'"); break; }
        }
    }
}

/* ---------- public entry ---------- */
static void tok_clone_move(Token *dst, Token *src) { *dst = *src; src->sval = NULL; src->text = NULL; }

Program *parse_program(const char *code, ErrList *errs) {
    char **inc = NULL; int ninc = 0; DefineEntry *defs = NULL; int ndef = 0; char *clean = NULL;
    extract_directives(code, &inc, &ninc, &defs, &ndef, &clean, errs);
    Program *p = xcalloc(1, sizeof(Program));
    for (int i = 0; i < ninc; i++) { add_include(p, inc[i]); free(inc[i]); } free(inc);
    for (int i = 0; i < ndef; i++) { program_add_define(p, defs[i].name, defs[i].value); free(defs[i].name); free(defs[i].value); } free(defs);
    TokenVec raw; memset(&raw, 0, sizeof(raw));
    lex_source(clean, &raw, errs); free(clean);
    TokenVec toks; memset(&toks, 0, sizeof(toks));
    for (int i = 0; i < raw.n; i++) {
        Token *t = &raw.t[i];
        if (t->kind == TK_ID) {
            int found = 0; const char *val = NULL;
            for (int d = 0; d < p->ndefines; d++) if (strcmp(p->defines[d].name, t->sval) == 0) { found = 1; val = p->defines[d].value; break; }
            if (found) {
                if (!val || !*val) continue;
                TokenVec mv; memset(&mv, 0, sizeof(mv)); lex_source(val, &mv, errs);
                for (int j = 0; j < mv.n; j++) if (mv.t[j].kind != TK_EOF) { Token nt; tok_clone_move(&nt, &mv.t[j]); tv_push(&toks, nt); }
                tv_free(&mv); continue;
            }
        }
        Token nt; tok_clone_move(&nt, t); tv_push(&toks, nt);
    }
    tv_free(&raw);
    if (toks.n == 0) tv_push(&toks, (Token){ .kind = TK_EOF, .line = 1 });
    Parser ps; memset(&ps, 0, sizeof(ps)); ps.p = p; ps.t = toks.t; ps.n = toks.n; ps.pos = 0; ps.errs = errs;
    if (setjmp(ps.jb) == 0) parse_top_level(&ps);
    tv_free(&toks);
    return p;
}

/* minimal token kind text for diagnostics */
const char *tok_kind_text(TokKind k) {
    switch (k) {
        case TK_EOF: return "<文件结束>"; case TK_ID: return "<标识符>"; case TK_NUM: return "<数字>"; case TK_STR: return "<字符串>"; case TK_CHAR: return "<字符>";
        case TK_SEMI: return ";"; case TK_LPAREN: return "("; case TK_RPAREN: return ")"; case TK_LBRACE: return "{"; case TK_RBRACE: return "}";
        case TK_LBRACKET: return "["; case TK_RBRACKET: return "]"; case TK_COMMA: return ","; case TK_ASSIGN: return "="; case TK_COLON: return ":";
        case TK_INT: return "int"; case TK_CHAR_KW: return "char"; case TK_VOID: return "void"; case TK_IF: return "if"; case TK_WHILE: return "while"; case TK_FOR: return "for"; case TK_RETURN: return "return";
        case TK_DO: return "do"; case TK_SWITCH: return "switch"; case TK_CASE: return "case"; case TK_DEFAULT: return "default"; case TK_GOTO: return "goto"; case TK_UNION: return "union"; case TK_ENUM: return "enum";
        default: return "<符号>";
    }
}
