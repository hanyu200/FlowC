/* FlowC VM: AST -> bytecode compiler + explicit-frame stack machine. */
#include "flowc.h"

#define ALIGN_UP(x, a) (((x) + ((a) > 0 ? (a) : 1) - 1) / ((a) > 0 ? (a) : 1) * ((a) > 0 ? (a) : 1))

typedef struct { int addr, len; unsigned char *bytes; } StrLit;
static StrLit *g_strs; static int g_nstrs, g_strcap; static int g_static_cur;
static int pending_static_end(void) { return g_static_cur; }
static int alloc_static_obj(Type *t) {
    int a = t->align > 0 ? t->align : 1; g_static_cur = ALIGN_UP(g_static_cur, a);
    int addr = g_static_cur; g_static_cur += t->size > 0 ? t->size : 1; return addr;
}
static int add_strlit(const char *s, int len) {
    if (g_nstrs >= g_strcap) { g_strcap = g_strcap ? g_strcap * 2 : 32; g_strs = xrealloc(g_strs, sizeof(StrLit) * (size_t)g_strcap); }
    int addr = g_static_cur; g_static_cur += len + 1;
    StrLit *sl = &g_strs[g_nstrs++]; sl->addr = addr; sl->len = len; sl->bytes = xmalloc((size_t)len + 1); memcpy(sl->bytes, s, (size_t)len); sl->bytes[len] = 0; return addr;
}

typedef struct LoopCtx {
    int gid; struct LoopCtx *parent;
    int *breaks, nb, cb; int *conts, nc, cc;
} LoopCtx;
typedef struct Compiler {
    Program *p; ErrList *errs; int failed; Func *fn; int cur_gid, cur_line; LoopCtx *loop;
} Compiler;

static void cerr(Compiler *c, int line, const char *fmt, ...) {
    char buf[512]; va_list ap; va_start(ap, fmt); vsnprintf(buf, sizeof(buf), fmt, ap); va_end(ap);
    char nid[160]; if (c->fn && c->cur_gid >= 0) { snprintf(nid, sizeof(nid), "%s#%d", c->fn->name, c->cur_gid); err_add(c->errs, line, nid, "%s", buf); } else err_add(c->errs, line, NULL, "%s", buf);
    c->failed = 1;
}
static int emit(Compiler *c, int op, int a, int b, int64_t imm, Type *ty) {
    Func *f = c->fn;
    if (f->ncode >= f->codecap) { f->codecap = f->codecap ? f->codecap * 2 : 128; f->code = xrealloc(f->code, sizeof(Instr) * (size_t)f->codecap); }
    Instr *in = &f->code[f->ncode]; memset(in, 0, sizeof(*in));
    in->op = (uint16_t)op; in->a = a; in->b = b; in->imm = imm; in->ty = ty; in->gid = c->cur_gid; in->line = c->cur_line;
    in->edge = PORT_NONE; in->edge_zero = PORT_NONE; in->edge_nonzero = PORT_NONE; in->phase = NULL; in->target = -1;
    return f->ncode++;
}
static void finish_simple(Compiler *c, int idx, PortCode edge, const char *phase) { Instr *in = &c->fn->code[idx]; in->end = 1; in->edge = (unsigned char)edge; in->phase = phase; }
static void finish_branch(Compiler *c, int idx, PortCode zero, PortCode nonzero, const char *phase) { Instr *in = &c->fn->code[idx]; in->end = 1; in->edge_zero = (unsigned char)zero; in->edge_nonzero = (unsigned char)nonzero; in->phase = phase; }
static int emit_jump(Compiler *c, int op) { return emit(c, op, 0, 0, -1, NULL); }
static void patch_jump(Compiler *c, int idx, int target) { c->fn->code[idx].imm = target; }
static void loop_add(LoopCtx *l, int **arr, int *n, int *cap, int idx) { if (*n >= *cap) { *cap = *cap ? *cap * 2 : 8; *arr = xrealloc(*arr, sizeof(int) * (size_t)*cap); } (*arr)[(*n)++] = idx; }

static void compile_expr(Compiler *c, Expr *e);
static void compile_cond(Compiler *c, Expr *e);
static void compile_lval(Compiler *c, Expr *e);
static void compile_var_init(Compiler *c, Var *v);
static void compile_stmt(Compiler *c, Stmt *s);

static Var *root_var(Expr *e) {
    if (!e) return NULL;
    if (e->kind == EX_VAR) return e->var;
    if (e->kind == EX_INDEX) return root_var(e->l);
    if (e->kind == EX_MEMBER && !e->is_arrow) return root_var(e->l);
    return NULL;
}
static void emit_mark_var(Compiler *c, Expr *e) {
    Var *v = root_var(e); if (!v) return; if (v->storage == 0 || v->storage == 1) emit(c, OP_MARK_INIT, v->id, 0, 0, NULL);
}
static void emit_var_addr(Compiler *c, Var *v) {
    if (v->storage == 0 || v->storage == 1) emit(c, OP_PUSH_LOCAL, 0, 0, v->offset, NULL);
    else emit(c, OP_PUSH_GLOBAL, 0, 0, v->offset, NULL);
}
static void emit_var_addr_off(Compiler *c, Var *v, int reloff) {
    if (v->storage == 0 || v->storage == 1) emit(c, OP_PUSH_LOCAL, 0, 0, (int64_t)v->offset + reloff, NULL);
    else emit(c, OP_PUSH_GLOBAL, 0, 0, (int64_t)v->offset + reloff, NULL);
}
static void emit_push_int(Compiler *c, int64_t v) { emit(c, OP_PUSH, 0, 0, v, NULL); }
static void emit_conv(Compiler *c, Type *src, Type *dst) {
    if (!src || !dst || !type_is_arith(src) || !type_is_arith(dst)) return;
    if (src->kind == TY_FLOAT || dst->kind == TY_FLOAT) {
        int idx = emit(c, OP_CAST, 0, 0, 0, dst); c->fn->code[idx].src_ty = src;
    }
}
static int64_t double_bits(double d) { uint64_t u; memcpy(&u, &d, 8); return (int64_t)u; }
static void emit_push_double(Compiler *c, double d) { emit(c, OP_PUSH, 0, 0, double_bits(d), type_float_basic(1)); }
static void emit_bin(Compiler *c, int op, Type *ty) { emit(c, OP_BIN, op, 0, 0, ty); }

static void compile_lval(Compiler *c, Expr *e) {
    if (!e || c->failed) return;
    switch (e->kind) {
        case EX_VAR:
            if (!e->var) { cerr(c, e->line, "语义错误：标识符 %s 不是变量", e->name ? e->name : "?"); return; }
            emit_var_addr(c, e->var); return;
        case EX_DEREF: compile_expr(c, e->l); return;
        case EX_INDEX: {
            Type *bt = e->l->type;
            if (bt && bt->kind == TY_ARRAY) compile_lval(c, e->l); else compile_expr(c, e->l);
            compile_expr(c, e->r);
            int esz = e->type ? e->type->size : 1; if (esz < 1) esz = 1;
            emit_push_int(c, esz); emit_bin(c, BIN_MUL, type_basic(3, 0)); emit_bin(c, BIN_ADD, NULL);
            return;
        }
        case EX_MEMBER: {
            int off = 0;
            if (e->l && e->l->type) {
                Type *bt = e->is_arrow ? (e->l->type->kind == TY_PTR ? e->l->type->base : NULL) : e->l->type;
                if (bt && bt->kind == TY_STRUCT && bt->sdef) { Member *m = struct_member(bt->sdef, e->member); if (m) off = m->offset; }
            }
            if (e->is_arrow) compile_expr(c, e->l);
            else if (e->l->kind == EX_VAR || e->l->kind == EX_INDEX || (e->l->kind == EX_MEMBER) || e->l->kind == EX_DEREF) compile_lval(c, e->l);
            else compile_expr(c, e->l); /* struct rvalue (e.g. function call result) address */
            if (off) { emit_push_int(c, off); emit_bin(c, BIN_ADD, NULL); }
            return;
        }
        case EX_STR: compile_expr(c, e); return;
        default: cerr(c, e->line, "语义错误：这里需要左值，但表达式不可取地址"); return;
    }
}

static void compile_incdec(Compiler *c, Expr *e) {
    Expr *o = e->l; Type *t = o->type; int is_inc = (e->op == UOP_PREINC || e->op == UOP_POSTINC); int is_post = (e->op == UOP_POSTINC || e->op == UOP_POSTDEC);
    if (t->kind == TY_FLOAT) {
        Type *calc = type_promote(t);
        compile_lval(c, o); emit(c, OP_DUP, 0, 0, 0, NULL); emit(c, OP_LOAD, 0, 0, 0, t); emit_conv(c, t, calc);
        emit_push_double(c, is_inc ? 1.0 : -1.0); emit_bin(c, BIN_ADD, calc); emit_conv(c, calc, t); emit(c, OP_STORE, 0, 0, 0, t);
        if (is_post) { emit_conv(c, t, calc); emit_push_double(c, is_inc ? 1.0 : -1.0); emit_bin(c, BIN_SUB, calc); }
        emit_mark_var(c, o); return;
    }
    int64_t delta = 1; if (t->kind == TY_PTR) { delta = t->base->size; if (delta < 1) delta = 1; }
    if (!is_inc) delta = -delta;
    Type *calc = t->kind == TY_PTR ? t : type_promote(t);
    compile_lval(c, o);
    emit(c, OP_DUP, 0, 0, 0, NULL);
    emit(c, OP_LOAD, 0, 0, 0, t);
    emit_push_int(c, delta);
    emit_bin(c, BIN_ADD, calc);
    emit(c, OP_STORE, 0, 0, 0, t);
    if (is_post) { emit_push_int(c, delta); emit_bin(c, BIN_SUB, calc); }
    emit_mark_var(c, o);
}

static void compile_short_circuit(Compiler *c, Expr *e, int is_and) {
    if (is_and) {
        compile_cond(c, e->l);
        int j1 = emit_jump(c, OP_JZ);
        compile_cond(c, e->r);
        int j2 = emit_jump(c, OP_JZ);
        emit_push_int(c, 1); int jend = emit_jump(c, OP_JMP);
        int falsePos = c->fn->ncode; patch_jump(c, j1, falsePos); patch_jump(c, j2, falsePos);
        emit_push_int(c, 0);
        patch_jump(c, jend, c->fn->ncode);
    } else {
        compile_cond(c, e->l);
        int j1 = emit_jump(c, OP_JNZ);
        compile_cond(c, e->r);
        int j2 = emit_jump(c, OP_JNZ);
        emit_push_int(c, 0); int jend = emit_jump(c, OP_JMP);
        int truePos = c->fn->ncode; patch_jump(c, j1, truePos); patch_jump(c, j2, truePos);
        emit_push_int(c, 1);
        patch_jump(c, jend, c->fn->ncode);
    }
}

static void compile_call(Compiler *c, Expr *e) {
    if (e->builtin_id >= 0) {
        const BuiltinInfo *bi = builtin_by_id(e->builtin_id);
        if (!bi || !program_has_include(c->p, bi->lib)) {
            cerr(c, e->line, "未 include <%s>：函数 %s 不可用（请在预处理区勾选对应库）", bi ? bi->lib : "?", bi ? bi->name : e->name);
            return;
        }
        for (int i = 0; i < e->nargs; i++) {
            compile_expr(c, e->args[i]);
            Type *at = e->args[i]->type;
            /* C default argument promotion: float -> double; math builtins take double. */
            if (at && at->kind == TY_FLOAT && at->bits == 32) emit_conv(c, at, type_float_basic(1));
            if (e->builtin_id >= 30 && e->builtin_id <= 34 && at && type_is_arith(at) && !(at->kind == TY_FLOAT && at->bits == 64)) emit_conv(c, at, type_float_basic(1));
        }
        emit(c, OP_BUILTIN, e->builtin_id, e->nargs, 0, e->type);
        return;
    }
    Func *fn = e->callee;
    if (!fn) { cerr(c, e->line, "未解析的函数调用：%s", e->name ? e->name : "?"); return; }
    if (!fn->is_definition) { cerr(c, e->line, "函数 %s 未定义：若是自定义库函数，请导入库并勾选 include；否则检查函数名拼写", fn->name); return; }
    if (fn->nparams != e->nargs) { cerr(c, e->line, "函数 %s 参数个数不匹配（需要 %d，实际 %d）", fn->name, fn->nparams, e->nargs); return; }
    for (int i = 0; i < e->nargs; i++) {
        Expr *a = e->args[i]; Type *pt = fn->params[i]->type;
        compile_expr(c, a);
        if (pt->kind == TY_PTR && a->type && a->type->kind == TY_INT) emit(c, OP_CAST, 0, 0, 0, pt);
        emit_conv(c, a->type, pt);
        /* scalar conversion happens when copying into parameter slot */
    }
    int ret_off = -1;
    if (fn->ret->kind == TY_STRUCT) {
        int al = fn->ret->align > 0 ? fn->ret->align : 8; ret_off = (int)ALIGN_UP(c->fn->frame_size, al); c->fn->frame_size = ret_off + fn->ret->size;
    }
    emit(c, OP_CALL, fn->index, e->nargs, ret_off, e->type);
}

static void compile_expr(Compiler *c, Expr *e) {
    if (!e || c->failed) return;
    switch (e->kind) {
        case EX_INT:
            if (e->type && e->type->kind == TY_FLOAT) {
                if (e->type->bits == 32) { float f = (float)e->fval; uint32_t u; memcpy(&u, &f, 4); emit(c, OP_PUSH, 0, 0, (int64_t)u, e->type); }
                else emit(c, OP_PUSH, 0, 0, double_bits(e->fval), e->type);
                return;
            }
            emit(c, OP_PUSH, 0, 0, e->lit_unsigned && e->uval > (uint64_t)INT64_MAX ? (int64_t)e->uval : e->ival, e->type); return;
        case EX_CHAR: emit(c, OP_PUSH, 0, 0, e->ival, e->type); return;
        case EX_NULL: emit(c, OP_PUSH, 0, 0, 0, e->type); return;
        case EX_STR: {
            int addr = add_strlit(e->name ? e->name : "", e->slen); e->str_addr = addr;
            emit(c, OP_PUSH, 0, 0, addr, e->type); return;
        }
        case EX_VAR: {
            compile_lval(c, e);
            if (!e->type) return;
            if (e->type->kind == TY_ARRAY || e->type->kind == TY_STRUCT) return; /* decay / aggregate address */
            emit(c, OP_LOAD, 0, 0, 0, e->type); return;
        }
        case EX_ADDR: compile_lval(c, e->l); emit(c, OP_CAST, 0, 0, 0, type_ptr(e->l->type)); return;
        case EX_DEREF: compile_expr(c, e->l); if (e->type->kind == TY_ARRAY || e->type->kind == TY_STRUCT) return; emit(c, OP_LOAD, 0, 0, 0, e->type); return;
        case EX_INDEX: compile_lval(c, e); if (e->type->kind == TY_ARRAY || e->type->kind == TY_STRUCT) return; emit(c, OP_LOAD, 0, 0, 0, e->type); return;
        case EX_MEMBER: compile_lval(c, e); if (e->type->kind == TY_ARRAY || e->type->kind == TY_STRUCT) return; emit(c, OP_LOAD, 0, 0, 0, e->type); return;
        case EX_POSTFIX: compile_incdec(c, e); return;
        case EX_UNARY:
            switch (e->op) {
                case UOP_PREINC: case UOP_PREDEC: compile_incdec(c, e); return;
                case UOP_PLUS: compile_expr(c, e->l); if (e->type->kind == TY_FLOAT) emit_conv(c, e->l->type, e->type); else if (e->type->kind == TY_INT && e->type->bits > 0) emit(c, OP_CAST, 0, 0, 0, e->type); return;
                case UOP_MINUS: { compile_expr(c, e->l); int u = emit(c, OP_UN, UOP_MINUS, 0, 0, e->type); c->fn->code[u].src_ty = e->l->type; return; }
                case UOP_BNOT: compile_expr(c, e->l); emit(c, OP_UN, UOP_BNOT, 0, 0, e->type); return;
                case UOP_NOT: { compile_expr(c, e->l); int u = emit(c, OP_UN, UOP_NOT, 0, 0, e->type); c->fn->code[u].src_ty = e->l->type; return; }
                default: cerr(c, e->line, "内部错误：未知一元运算"); return;
            }
        case EX_CAST:
            compile_expr(c, e->l);
            if (e->type->kind == TY_VOID) { emit(c, OP_POP, 0, 0, 0, NULL); emit_push_int(c, 0); }
            else { int k = emit(c, OP_CAST, 0, 0, 0, e->type); c->fn->code[k].src_ty = e->l->type; }
            return;
        case EX_SIZEOF_TYPE: emit(c, OP_PUSH, 0, 0, e->cast_type ? e->cast_type->size : 0, e->type); return;
        case EX_SIZEOF_EXPR: emit(c, OP_PUSH, 0, 0, e->l && e->l->type ? e->l->type->size : 0, e->type); return;
        case EX_TERNARY: {
            compile_cond(c, e->l);
            int jz = emit_jump(c, OP_JZ);
            compile_expr(c, e->r); emit_conv(c, e->r->type, e->type); if (e->type && e->type->kind == TY_PTR && e->r->type && e->r->type->kind == TY_INT) emit(c, OP_CAST, 0, 0, 0, e->type);
            int jend = emit_jump(c, OP_JMP);
            patch_jump(c, jz, c->fn->ncode);
            compile_expr(c, e->third); emit_conv(c, e->third->type, e->type); if (e->type && e->type->kind == TY_PTR && e->third->type && e->third->type->kind == TY_INT) emit(c, OP_CAST, 0, 0, 0, e->type);
            patch_jump(c, jend, c->fn->ncode); return;
        }
        case EX_COMMA: compile_expr(c, e->l); emit(c, OP_POP, 0, 0, 0, NULL); compile_expr(c, e->r); return;
        case EX_CALL: compile_call(c, e); return;
        case EX_BINARY: {
            int op = e->op;
            if (op == TK_ANDAND || op == TK_OROR) { compile_short_circuit(c, e, op == TK_ANDAND); return; }
            Type *lt = type_decay(e->l->type), *rt = type_decay(e->r->type);
            int is_arith = (op == TK_PLUS || op == TK_MINUS);
            if (is_arith && lt->kind == TY_PTR && rt->kind == TY_INT) {
                compile_expr(c, e->l); compile_expr(c, e->r); int sz = lt->base->size > 0 ? lt->base->size : 1;
                if (sz > 1) { emit_push_int(c, sz); emit_bin(c, BIN_MUL, type_basic(3, 0)); }
                emit_bin(c, op == TK_PLUS ? BIN_ADD : BIN_SUB, NULL); emit(c, OP_CAST, 0, 0, 0, lt); return;
            }
            if (op == TK_PLUS && rt->kind == TY_PTR && lt->kind == TY_INT) {
                compile_expr(c, e->l); int sz = rt->base->size > 0 ? rt->base->size : 1;
                if (sz > 1) { emit_push_int(c, sz); emit_bin(c, BIN_MUL, type_basic(3, 0)); }
                compile_expr(c, e->r); emit_bin(c, BIN_ADD, NULL); emit(c, OP_CAST, 0, 0, 0, rt); return;
            }
            if (op == TK_MINUS && lt->kind == TY_PTR && rt->kind == TY_PTR) {
                compile_expr(c, e->l); compile_expr(c, e->r); emit_bin(c, BIN_SUB, NULL); int sz = lt->base->size > 0 ? lt->base->size : 1;
                if (sz > 1) { emit_push_int(c, sz); emit_bin(c, BIN_DIV, type_basic(3, 0)); }
                emit(c, OP_CAST, 0, 0, 0, type_basic(3, 0)); return;
            }
            if (type_is_arith(lt) && type_is_arith(rt)) {
                if (op == TK_SHL || op == TK_SHR) { compile_expr(c, e->l); compile_expr(c, e->r); emit_bin(c, op == TK_SHL ? BIN_SHL : BIN_SHR, e->type); return; }
                Type *res, *pa, *pb; type_usual(lt, rt, &res, &pa, &pb);
                int iscmp = (op == TK_EQ || op == TK_NE || op == TK_LT || op == TK_LE || op == TK_GT || op == TK_GE);
                Type *optype = iscmp ? res : res;
                compile_expr(c, e->l); emit_conv(c, lt, optype); compile_expr(c, e->r); emit_conv(c, rt, optype);
                Type *opty; switch (op) {
                    case TK_PLUS: opty = res; emit_bin(c, BIN_ADD, optype); break; case TK_MINUS: emit_bin(c, BIN_SUB, optype); break;
                    case TK_STAR: emit_bin(c, BIN_MUL, optype); break; case TK_SLASH: emit_bin(c, BIN_DIV, optype); break; case TK_PERCENT: emit_bin(c, BIN_MOD, optype); break;
                    case TK_AMP: emit_bin(c, BIN_AND, res); break; case TK_PIPE: emit_bin(c, BIN_OR, res); break; case TK_CARET: emit_bin(c, BIN_XOR, res); break;
                    default: {
                        int bop = op == TK_EQ ? BIN_EQ : op == TK_NE ? BIN_NE : op == TK_LT ? BIN_LT : op == TK_LE ? BIN_LE : op == TK_GT ? BIN_GT : BIN_GE;
                        emit_bin(c, bop, res); break;
                    }
                } (void)opty; return;
            }
            if ((lt->kind == TY_PTR || rt->kind == TY_PTR) && (op == TK_EQ || op == TK_NE || op == TK_LT || op == TK_LE || op == TK_GT || op == TK_GE)) {
                Type *pt = lt->kind == TY_PTR ? lt : rt;
                compile_expr(c, e->l); compile_expr(c, e->r);
                int bop = op == TK_EQ ? BIN_EQ : op == TK_NE ? BIN_NE : op == TK_LT ? BIN_LT : op == TK_LE ? BIN_LE : op == TK_GT ? BIN_GT : BIN_GE;
                emit_bin(c, bop, pt); return;
            }
            cerr(c, e->line, "语义错误：不支持的二元运算操作数类型"); return;
        }
        case EX_ASSIGN: {
            Type *lt = e->l->type; int op = e->op;
            if (op == AOP_ASSIGN) {
                if (lt->kind == TY_STRUCT) { compile_lval(c, e->l); compile_expr(c, e->r); emit(c, OP_MEMCPY, 0, 0, lt->size, lt); emit_mark_var(c, e->l); return; }
                compile_lval(c, e->l); compile_expr(c, e->r); emit_conv(c, e->r->type, lt); emit(c, OP_STORE, 0, 0, 0, lt); emit_mark_var(c, e->l); return;
            }
            Type *rt = type_decay(e->r->type); Type *calc = lt; int bop = BIN_ADD; int is_shift = 0;
            switch (op) { case AOP_ADD: bop = BIN_ADD; break; case AOP_SUB: bop = BIN_SUB; break; case AOP_MUL: bop = BIN_MUL; break; case AOP_DIV: bop = BIN_DIV; break; case AOP_MOD: bop = BIN_MOD; break; case AOP_AND: bop = BIN_AND; break; case AOP_OR: bop = BIN_OR; break; case AOP_XOR: bop = BIN_XOR; break; case AOP_SHL: bop = BIN_SHL; is_shift = 1; break; case AOP_SHR: bop = BIN_SHR; is_shift = 1; break; default: break; }
            if (is_shift) calc = type_promote(lt);
            else if (type_is_arith(lt) && type_is_arith(rt)) { Type *pa, *pb; type_usual(lt, rt, &calc, &pa, &pb); }
            else if (lt->kind == TY_PTR) calc = lt;
            compile_lval(c, e->l); /* stack: addr */
            emit(c, OP_DUP, 0, 0, 0, NULL); emit(c, OP_LOAD, 0, 0, 0, lt); emit_conv(c, lt, calc); /* addr, old converted */
            if (!is_shift && lt->kind == TY_PTR && (bop == BIN_ADD || bop == BIN_SUB)) {
                compile_expr(c, e->r); int sz = lt->base->size > 0 ? lt->base->size : 1; if (sz > 1) { emit_push_int(c, sz); emit_bin(c, BIN_MUL, type_basic(3, 0)); }
            } else compile_expr(c, e->r);
            if (!(lt->kind == TY_PTR)) emit_conv(c, rt, calc);
            emit_bin(c, bop, calc);
            emit_conv(c, calc, lt);
            emit(c, OP_STORE, 0, 0, 0, lt); emit_mark_var(c, e->l); return;
        }
        default: cerr(c, e->line, "内部错误：无法编译表达式 kind=%d", (int)e->kind); return;
    }
}

/* ---------- initializers ---------- */
static void compile_cond(Compiler *c, Expr *e) {
    if (!e || !e->type || e->type->kind != TY_FLOAT) { compile_expr(c, e); return; }
    Type *calc = type_promote(e->type); compile_expr(c, e); emit_conv(c, e->type, calc); emit_push_double(c, 0.0); emit_bin(c, BIN_NE, calc);
}
static void compile_init_rec(Compiler *c, Var *v, int off, Type *t, Expr *init) {
    if (!init || c->failed) return;
    if (init->kind == EX_INIT_LIST) {
        if (t->kind == TY_ARRAY) {
            for (int i = 0; i < init->nitems && i < t->len; i++) {
                Expr *it = init->items[i]; Type *et = t->base; int eo = off + i * et->size;
                if (it->kind == EX_INIT_LIST) compile_init_rec(c, v, eo, et, it);
                else if (et->kind == TY_ARRAY && it->kind == EX_STR) { emit_var_addr_off(c, v, eo); compile_expr(c, it); emit(c, OP_MEMCPY, 0, 0, it->slen + 1 <= et->size ? it->slen + 1 : et->size, et); emit(c, OP_POP, 0, 0, 0, NULL); }
                else if (et->kind == TY_STRUCT) { emit_var_addr_off(c, v, eo); compile_expr(c, it); emit(c, OP_MEMCPY, 0, 0, et->size, et); emit(c, OP_POP, 0, 0, 0, NULL); }
                else { emit_var_addr_off(c, v, eo); compile_expr(c, it); emit_conv(c, it->type, et); emit(c, OP_STORE, 0, 0, 0, et); emit(c, OP_POP, 0, 0, 0, NULL); }
            }
            return;
        }
        if (t->kind == TY_STRUCT) {
            int idx = 0;
            for (Member *m = t->sdef ? t->sdef->members : NULL; m && idx < init->nitems; m = m->next, idx++) {
                Expr *it = init->items[idx]; int mo = off + m->offset;
                if (it->kind == EX_INIT_LIST) compile_init_rec(c, v, mo, m->type, it);
                else if (m->type->kind == TY_STRUCT) { emit_var_addr_off(c, v, mo); compile_expr(c, it); emit(c, OP_MEMCPY, 0, 0, m->type->size, m->type); emit(c, OP_POP, 0, 0, 0, NULL); }
                else if (m->type->kind == TY_ARRAY && it->kind == EX_STR) { emit_var_addr_off(c, v, mo); compile_expr(c, it); emit(c, OP_MEMCPY, 0, 0, it->slen + 1 <= m->type->size ? it->slen + 1 : m->type->size, m->type); emit(c, OP_POP, 0, 0, 0, NULL); }
                else { emit_var_addr_off(c, v, mo); compile_expr(c, it); emit_conv(c, it->type, m->type); emit(c, OP_STORE, 0, 0, 0, m->type); emit(c, OP_POP, 0, 0, 0, NULL); }
            }
            return;
        }
        if (init->nitems > 0) compile_init_rec(c, v, off, t, init->items[0]);
        return;
    }
    if (t->kind == TY_ARRAY && t->base->kind == TY_INT && t->base->bits == 8 && init->kind == EX_STR) {
        emit_var_addr_off(c, v, off); compile_expr(c, init);
        int n = init->slen + 1; if (n > t->size) n = t->size;
        emit(c, OP_MEMCPY, 0, 0, n, t); emit(c, OP_POP, 0, 0, 0, NULL); return;
    }
    if (t->kind == TY_STRUCT) { emit_var_addr_off(c, v, off); compile_expr(c, init); emit(c, OP_MEMCPY, 0, 0, t->size, t); emit(c, OP_POP, 0, 0, 0, NULL); return; }
    if (t->kind == TY_ARRAY) { cerr(c, init->line, "数组只能用初始化列表或字符串字面量初始化"); return; }
    emit_var_addr_off(c, v, off); compile_expr(c, init); emit_conv(c, init->type, t); emit(c, OP_STORE, 0, 0, 0, t);
    /* leave value? for consistency as expression-like helper, pop */
    emit(c, OP_POP, 0, 0, 0, NULL);
}
static void compile_var_init(Compiler *c, Var *v) {
    if (!v->init) return;
    if (v->type->kind == TY_ARRAY || v->type->kind == TY_STRUCT) {
        emit_var_addr(c, v); emit(c, OP_MEMSET0, 0, 0, v->type->size, v->type); emit(c, OP_POP, 0, 0, 0, NULL);
    }
    compile_init_rec(c, v, 0, v->type, v->init);
    if (v->storage == 0 || v->storage == 1) emit(c, OP_MARK_INIT, v->id, 0, 0, NULL);
}

/* ---------- loop condition helper: leaves 1 if body should run ---------- */
static void compile_loop_cond(Compiler *c, Expr *cond, Expr *breakIf) {
    if (!cond) emit_push_int(c, 1); else compile_cond(c, cond);
    if (breakIf) {
        int jz = emit_jump(c, OP_JZ);
        compile_cond(c, breakIf);
        int jnz = emit_jump(c, OP_JNZ);
        emit_push_int(c, 1); int jend = emit_jump(c, OP_JMP);
        int falsePos = c->fn->ncode; patch_jump(c, jz, falsePos); patch_jump(c, jnz, falsePos);
        emit_push_int(c, 0); patch_jump(c, jend, c->fn->ncode);
    }
}

static void compile_stmt(Compiler *c, Stmt *s) {
    if (!s || c->failed || s->is_folded) return;
    Func *fn = c->fn;
    switch (s->kind) {
        case ST_BLOCK: for (Stmt *it = s->list; it && !c->failed; it = it->next) compile_stmt(c, it); return;
        case ST_EMPTY: return;
        case ST_OPAQUE: {
            char *preview = s->raw ? xstrndup(s->raw, 160) : xstrdup("?");
            cerr(c, s->line, "流程图已保留该不支持的语句为 process，但当前解释器不能执行：%s", preview);
            free(preview); return;
        }
        case ST_DECL: {
            for (int i = 0; i < s->ndecls && !c->failed; i++) {
                Var *v = s->decls[i]; if (!v->init || v->init_hoisted) continue;
                c->cur_gid = v->init_gid >= 0 ? v->init_gid : 0; c->cur_line = s->line;
                compile_var_init(c, v);
                int m = emit(c, OP_NOP, 0, 0, 0, NULL); finish_simple(c, m, PORT_OUT, NULL);
            }
            return;
        }
        case ST_EXPR: {
            c->cur_gid = s->gid; c->cur_line = s->line;
            compile_expr(c, s->expr);
            int idx = emit(c, OP_POP, 0, 0, 0, NULL);
            finish_simple(c, idx, PORT_OUT, NULL);
            return;
        }
        case ST_RETURN: {
            c->cur_gid = s->gid; c->cur_line = s->line;
            if (s->expr) {
                if (fn->ret->kind == TY_VOID) { compile_expr(c, s->expr); emit(c, OP_POP, 0, 0, 0, NULL); emit_push_int(c, 0); }
                else { compile_expr(c, s->expr); emit_conv(c, s->expr->type, fn->ret); }
            } else emit_push_int(c, 0);
            int idx = emit(c, OP_RET, 0, 0, 0, fn->ret);
            finish_simple(c, idx, PORT_NONE, NULL); return;
        }
        case ST_BREAK: {
            c->cur_gid = s->gid; c->cur_line = s->line;
            if (!c->loop) { cerr(c, s->line, "break 不在循环体内"); return; }
            int idx = emit_jump(c, OP_JMP); finish_simple(c, idx, PORT_NONE, NULL); loop_add(c->loop, &c->loop->breaks, &c->loop->nb, &c->loop->cb, idx); return;
        }
        case ST_CONTINUE: {
            c->cur_gid = s->gid; c->cur_line = s->line;
            if (!c->loop) { cerr(c, s->line, "continue 不在循环体内"); return; }
            int idx = emit_jump(c, OP_JMP); finish_simple(c, idx, PORT_NONE, NULL); loop_add(c->loop, &c->loop->conts, &c->loop->nc, &c->loop->cc, idx); return;
        }
        case ST_IF: {
            c->cur_gid = s->gid; c->cur_line = s->line;
            if (!s->cond) { cerr(c, s->line, "if 条件包含不支持的表达式，流程图已保留分支但不能执行：%s", s->raw_cond ? s->raw_cond : ""); return; }
            compile_cond(c, s->cond);
            int jz = emit_jump(c, OP_JZ); finish_branch(c, jz, PORT_FALSE, PORT_TRUE, NULL);
            compile_stmt(c, s->body);
            int jend = emit_jump(c, OP_JMP);
            if (c->failed) return;
            int elsePos = fn->ncode; patch_jump(c, jz, elsePos);
            if (s->else_s) compile_stmt(c, s->else_s);
            patch_jump(c, jend, fn->ncode);
            return;
        }
        case ST_WHILE: {
            c->cur_gid = s->gid; c->cur_line = s->line;
            int entry = fn->ncode; LoopCtx lc; memset(&lc, 0, sizeof(lc)); lc.gid = s->gid; lc.parent = c->loop; c->loop = &lc;
            compile_loop_cond(c, s->cond, s->breakIf);
            int jz = emit_jump(c, OP_JZ); finish_branch(c, jz, PORT_EXIT, PORT_BODY, "TEST");
            compile_stmt(c, s->body);
            int back = emit(c, OP_JMP, 0, 0, entry, NULL); (void)back; fn->code[fn->ncode - 1].gid = -1;
            int cleanup = fn->ncode; patch_jump(c, jz, cleanup);
            for (int i = 0; i < lc.nb; i++) patch_jump(c, lc.breaks[i], cleanup);
            for (int i = 0; i < lc.nc; i++) patch_jump(c, lc.conts[i], entry);
            free(lc.breaks); free(lc.conts); c->loop = lc.parent; return;
        }
        case ST_DOWHILE: {
            c->cur_gid = s->gid; c->cur_line = s->line;
            int entry = fn->ncode;
            int marker = emit(c, OP_NOP, 0, 0, 0, NULL); finish_simple(c, marker, PORT_BODY, "ENTER");
            int bodyStart = fn->ncode;
            LoopCtx lc; memset(&lc, 0, sizeof(lc)); lc.gid = s->gid; lc.parent = c->loop; c->loop = &lc;
            compile_stmt(c, s->body);
            int tail = fn->ncode; for (int i = 0; i < lc.nc; i++) patch_jump(c, lc.conts[i], tail);
            c->cur_gid = s->gid; c->cur_line = s->line;
            compile_loop_cond(c, s->cond, s->breakIf);
            int jz = emit_jump(c, OP_JZ); finish_branch(c, jz, PORT_EXIT, PORT_BODY, "TEST");
            int jb = emit(c, OP_JMP, 0, 0, bodyStart, NULL); fn->code[jb].gid = -1;
            int cleanup = fn->ncode; patch_jump(c, jz, cleanup);
            for (int i = 0; i < lc.nb; i++) patch_jump(c, lc.breaks[i], cleanup);
            free(lc.breaks); free(lc.conts); c->loop = lc.parent; return;
        }
        case ST_FOR: {
            c->cur_gid = s->gid; c->cur_line = s->line;
            for (int i = 0; i < s->ninit_decls; i++) { emit(c, OP_ACTIVATE, s->init_decls[i]->id, 0, 0, NULL); }
            for (int i = 0; i < s->ninit_decls; i++) { Var *v = s->init_decls[i]; if (v->init) compile_var_init(c, v); }
            if (s->expr) { compile_expr(c, s->expr); emit(c, OP_POP, 0, 0, 0, NULL); }
            c->cur_gid = s->gid; c->cur_line = s->line;
            compile_loop_cond(c, s->cond, s->breakIf);
            int jz = emit_jump(c, OP_JZ); finish_branch(c, jz, PORT_EXIT, PORT_BODY, "ENTER");
            int bodyStart = fn->ncode;
            LoopCtx lc; memset(&lc, 0, sizeof(lc)); lc.gid = s->gid; lc.parent = c->loop; c->loop = &lc;
            compile_stmt(c, s->body);
            int bodyEnd = emit_jump(c, OP_JMP);
            int afterBody = fn->ncode; patch_jump(c, bodyEnd, afterBody);
            int contTarget = -1; int hasStep = (s->step_gid >= 0 && s->step != NULL) || s->step != NULL;
            if (s->step_gid >= 0 && s->step) {
                /* external step node: header AFTER_BODY action reports edge "step", then process node runs */
                c->cur_gid = s->gid; c->cur_line = s->line;
                int mark = emit(c, OP_NOP, 0, 0, 0, NULL); finish_simple(c, mark, PORT_STEP, "AFTER_BODY");
                contTarget = fn->ncode;
                c->cur_gid = s->step_gid;
                compile_expr(c, s->step); int pop = emit(c, OP_POP, 0, 0, 0, NULL); finish_simple(c, pop, PORT_OUT, NULL);
            } else if (s->step) {
                contTarget = afterBody;
                c->cur_gid = s->gid; c->cur_line = s->line;
                compile_expr(c, s->step); int pop = emit(c, OP_POP, 0, 0, 0, NULL); finish_simple(c, pop, PORT_STEP, "AFTER_BODY");
            } else {
                contTarget = afterBody;
            }
            for (int i = 0; i < lc.nc; i++) patch_jump(c, lc.conts[i], contTarget);
            c->cur_gid = s->gid; c->cur_line = s->line;
            compile_loop_cond(c, s->cond, s->breakIf);
            int jz2 = emit_jump(c, OP_JZ); finish_branch(c, jz2, PORT_EXIT, PORT_BODY, hasStep ? "AFTER_STEP" : "TEST");
            int jb = emit(c, OP_JMP, 0, 0, bodyStart, NULL); fn->code[jb].gid = -1;
            int cleanup = fn->ncode; patch_jump(c, jz, cleanup); patch_jump(c, jz2, cleanup);
            for (int i = 0; i < lc.nb; i++) patch_jump(c, lc.breaks[i], cleanup);
            for (int i = 0; i < s->ninit_decls; i++) emit(c, OP_DEACTIVATE, s->init_decls[i]->id, 0, 0, NULL);
            free(lc.breaks); free(lc.conts); c->loop = lc.parent; return;
        }
    }
}

static int compile_init_function(Program *p, ErrList *errs) {
    /* __flowc_init__ initializes globals & static locals; not part of graph */
    Func *fn = xcalloc(1, sizeof(Func)); fn->name = xstrdup("__flowc_init__"); fn->ret = type_void(); fn->is_definition = 1; fn->is_compiled = 1; fn->is_lib = 1; fn->frame_size = 16;
    Compiler c; memset(&c, 0, sizeof(c)); c.p = p; c.errs = errs; c.fn = fn; c.cur_gid = -1; c.cur_line = 0;
    for (int i = 0; i < p->nglobals; i++) { Var *v = p->globals[i]; if (!v->init) continue; if (v->storage != 2 && v->storage != 3) continue; compile_var_init(&c, v); }
    int ret = emit(&c, OP_RET, 0, 0, 0, type_void()); (void)ret;
    fn->frame_size = (int)ALIGN_UP(fn->frame_size, 16);
    p->current = fn; /* reuse field to carry init func to vm_create */
    return !c.failed;
}

int vm_compile(Program *p, ErrList *errs) {
    g_nstrs = 0; g_static_cur = 0x1000;
    /* static layout */
    for (int i = 0; i < p->nglobals; i++) { Var *v = p->globals[i]; if (v->storage == 2 || v->storage == 3) { v->offset = alloc_static_obj(v->type); v->address_assigned = 1; } }
    for (int i = 0; i < p->nfuncs; i++) {
        Func *fn = p->funcs[i]; if (!fn->is_definition) continue;
        int cur = 0;
        for (int j = 0; j < fn->nvars; j++) {
            Var *v = fn->vars[j]; if (v->storage != 0 && v->storage != 1) continue;
            int al = v->type->align > 0 ? v->type->align : 1; cur = (int)ALIGN_UP(cur, al); v->offset = cur; cur += v->type->size; v->address_assigned = 1;
        }
        fn->frame_size = (int)ALIGN_UP(cur, 16); if (fn->frame_size < 16) fn->frame_size = 16;
        fn->ncode = 0; fn->ntemp = 0; fn->is_compiled = 0;
    }
    for (int i = 0; i < p->nfuncs; i++) {
        Func *fn = p->funcs[i]; if (!fn->is_definition) continue;
        Compiler c; memset(&c, 0, sizeof(c)); c.p = p; c.errs = errs; c.fn = fn; c.cur_gid = fn->start_gid; c.cur_line = fn->line;
        /* declaration/initializer prologue belongs to the start node action */
        for (int j = 0; j < fn->ndecl_order; j++) { Var *v = fn->decl_order[j]; if (v->storage == 0 && v->init && v->init_hoisted) compile_var_init(&c, v); }
        if (c.failed) continue;
        c.cur_gid = fn->start_gid; c.cur_line = fn->line;
        int st = emit(&c, OP_NOP, 0, 0, 0, NULL); finish_simple(&c, st, PORT_OUT, NULL);
        compile_stmt(&c, fn->body);
        if (c.failed) continue;
        if (fn->end_gid >= 0) { c.cur_gid = fn->end_gid; int ep = emit(&c, OP_RET, 0, 0, 0, fn->ret); finish_simple(&c, ep, PORT_NONE, NULL); }
        else { c.cur_gid = -1; emit(&c, OP_RET, 0, 0, 0, fn->ret); }
        fn->frame_size = (int)ALIGN_UP(fn->frame_size, 16); fn->is_compiled = 1;
    }
    if (errs->n - errs->warnings > 0) return 0;
    if (!compile_init_function(p, errs)) return 0;
    return 1;
}

#include "vm_runtime.inc"
