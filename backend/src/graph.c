#include "flowc.h"

/* =========================================================================
 * AST -> Graph JSON  (graph builder)
 * ========================================================================= */
typedef struct { int gid; const char *port; } ExitDesc;
typedef struct { ExitDesc *v; int n, cap; } ExitList;
static void exits_init(ExitList *e) { memset(e, 0, sizeof(*e)); }
static void exits_push(ExitList *e, int gid, const char *port) { if (e->n >= e->cap) { e->cap = e->cap ? e->cap * 2 : 8; e->v = xrealloc(e->v, sizeof(ExitDesc) * (size_t)e->cap); } e->v[e->n].gid = gid; e->v[e->n].port = port; e->n++; }
static void exits_free(ExitList *e) { free(e->v); e->v = NULL; e->n = e->cap = 0; }
static void exits_add_all(ExitList *dst, ExitList *src) { for (int i = 0; i < src->n; i++) exits_push(dst, src->v[i].gid, src->v[i].port); }

typedef struct { int if_gid, line; Expr *lhs, *rhs; int lhsScan, external; const char *op; } PendingLogic;
typedef struct { Func *f; cJSON *nodes, *edges, *dataEdges; int next_gid; PendingLogic *logic; int nlogic, caplogic; } GB;
static char *gid_str(GB *gb, int gid) { return xasprintf("%s#%d", gb->f->name, gid); }
static cJSON *add_node(GB *gb, const char *kind, int line) {
    int gid = gb->next_gid++; cJSON *n = cJSON_CreateObject(); cJSON_AddStringToObject(n, "id", gid_str(gb, gid)); cJSON_AddStringToObject(n, "kind", kind); cJSON_AddNumberToObject(n, "line", line);
    cJSON_AddItemToArray(gb->nodes, n); n->string = NULL; /* prevent cJSON from freeing */ (void)0;
    /* store gid privately via valuedouble? avoid; look up by index = gid */ return n;
}
static int node_gid(GB *gb) { return gb->next_gid; }
static void add_edge(GB *gb, int from, const char *fromPort, int to, const char *toPort) {
    cJSON *e = cJSON_CreateObject();
    char *fs = gid_str(gb, from), *ts = gid_str(gb, to);
    cJSON_AddStringToObject(e, "from", fs); cJSON_AddStringToObject(e, "fromPort", fromPort); cJSON_AddStringToObject(e, "to", ts); cJSON_AddStringToObject(e, "toPort", toPort);
    cJSON_AddItemToArray(gb->edges, e); free(fs); free(ts);
}
/* Value wire: a function-call node's returned value is assigned to a variable target node.
 * Kept separate from control edges so control-flow validation / VM takenEdges stay unchanged. */
static void add_data_edge(GB *gb, int from, int to) {
    cJSON *e = cJSON_CreateObject(); char *fs = gid_str(gb, from), *ts = gid_str(gb, to);
    cJSON_AddStringToObject(e, "from", fs); cJSON_AddStringToObject(e, "fromPort", "value");
    cJSON_AddStringToObject(e, "to", ts); cJSON_AddStringToObject(e, "toPort", "value");
    cJSON_AddItemToArray(gb->dataEdges, e); free(fs); free(ts);
}
static void add_typed_data_edge(GB *gb, int from, const char *fromPort, int to, const char *toPort) {
    cJSON *e = cJSON_CreateObject(); char *fs = gid_str(gb, from), *ts = gid_str(gb, to);
    cJSON_AddStringToObject(e, "from", fs); cJSON_AddStringToObject(e, "fromPort", fromPort);
    cJSON_AddStringToObject(e, "to", ts); cJSON_AddStringToObject(e, "toPort", toPort);
    cJSON_AddItemToArray(gb->dataEdges, e); free(fs); free(ts);
}
static const char *logic_op_text(int op) {
    switch (op) {
        /* Node notation uses a single '=' for equality judgment; generated C keeps '=='. */
        case TK_EQ: return "="; case TK_LT: return "<"; case TK_LE: return "<=";
        case TK_GT: return ">"; case TK_GE: return ">="; default: return NULL;
    }
}
static int expr_contains_call(Expr *e) {
    if (!e) return 0;
    if (e->kind == EX_CALL) return 1;
    if (expr_contains_call(e->l) || expr_contains_call(e->r) || expr_contains_call(e->third)) return 1;
    for (int i = 0; i < e->nargs; i++) if (expr_contains_call(e->args[i])) return 1;
    for (int i = 0; i < e->nitems; i++) if (expr_contains_call(e->items[i])) return 1;
    return 0;
}
/* Comparisons always carry both presentations. A function-result operand defaults to external
 * (call output -> comparison triangle -> bool -> IF); ordinary operands default to the compact
 * internal condition inside IF. The IF's displayMode is user-switchable without changing source. */
static int judgment_comparison(Expr *cond, Expr **lhs, Expr **rhs, int *lhsScan, const char **op) {
    if (!cond || cond->kind != EX_BINARY) return 0;
    const char *o = logic_op_text(cond->op); if (!o) return 0;
    if (!cond->l || !cond->r) return 0;
    if (cond->r->kind == EX_CALL && cond->r->builtin_id == 28) return 0; /* do not reverse operand order */
    *lhs = cond->l; *rhs = cond->r; *lhsScan = cond->l->kind == EX_CALL && cond->l->builtin_id == 28; *op = o; return 1;
}
static cJSON *node_at(GB *gb, int gid) { return cJSON_GetArrayItem(gb->nodes, gid); }
static void add_str_field(cJSON *n, const char *key, const char *val) { cJSON_AddStringToObject(n, key, val ? val : ""); }
static void add_expr_field(cJSON *n, const char *key, Expr *e) { if (e) { char *s = expr_to_str(e); cJSON_AddStringToObject(n, key, s); free(s); } else cJSON_AddStringToObject(n, key, ""); }

static int emit_stmt(GB *gb, Stmt *s, ExitList *out);
static int is_break_stmt(Stmt *s) {
    if (!s) return 0;
    if (s->kind == ST_BREAK) return 1;
    if (s->kind == ST_BLOCK && s->list && s->list == NULL) return 0;
    if (s->kind == ST_BLOCK && s->list && s->list->next == NULL && s->list->kind == ST_BREAK) return 1;
    return 0;
}
/* Recognize the canonical leading "if (breakIf) break;" in a FOR loop body and fold it into the for node.
 * WHILE / DO-WHILE no longer have an early-exit header field: their break statements stay ordinary
 * editable if/break nodes inside the loop, so the control flow shown is exactly the source flow. */
static Expr *fold_leading_break(Stmt *body) {
    if (!body) return NULL;
    Stmt *first = NULL;
    if (body->kind == ST_BLOCK) first = body->list;
    else if (body->kind == ST_IF) first = body;
    if (!first || first->is_folded) return NULL;
    if (first->kind == ST_IF && !first->else_s && is_break_stmt(first->body) && !first->cond->l) { /* plain cond */ }
    if (first->kind == ST_IF && !first->else_s && is_break_stmt(first->body)) {
        Expr *c = first->cond; first->is_folded = 1;
        if (body->kind == ST_BLOCK) body->list = first->next;
        return c;
    }
    return NULL;
}
/* Build a comma-expression that performs a non-hoisted local initializer (for the editable graph). */
static void init_emit_zero(Buf *b, Type *t, const char *acc, int *count) {
    if (t->kind == TY_ARRAY) { for (int i = 0; i < t->len; i++) { char *sub = xasprintf("%s[%d]", acc, i); init_emit_zero(b, t->base, sub, count); free(sub); } return; }
    if (t->kind == TY_STRUCT && t->sdef) { for (Member *m = t->sdef->members; m; m = m->next) { char *sub = xasprintf("%s.%s", acc, m->name); init_emit_zero(b, m->type, sub, count); free(sub); } return; }
    if (*count) buf_puts(b, ", "); buf_printf(b, "%s = 0", acc); (*count)++;
}
static void init_assign_rec(Buf *b, Type *t, Expr *init, const char *acc, int *count) {
    if (t->kind == TY_ARRAY) {
        if (init && init->kind == EX_STR && t->base->kind == TY_INT && t->base->bits == 8) {
            for (int i = 0; i < t->len; i++) {
                unsigned char byte = (i < init->slen) ? ((unsigned char *)init->name)[i] : 0;
                if (*count) buf_puts(b, ", "); buf_printf(b, "%s[%d] = %u", acc, i, (unsigned)byte); (*count)++;
            }
            return;
        }
        if (init && init->kind == EX_INIT_LIST) {
            for (int i = 0; i < t->len; i++) {
                char *sub = xasprintf("%s[%d]", acc, i);
                if (i < init->nitems) init_assign_rec(b, t->base, init->items[i], sub, count); else init_emit_zero(b, t->base, sub, count);
                free(sub);
            }
            return;
        }
        init_emit_zero(b, t, acc, count); return;
    }
    if (t->kind == TY_STRUCT && t->sdef) {
        Expr *list = (init && init->kind == EX_INIT_LIST) ? init : NULL;
        if (!list && init) {
            /* struct expression assignment, e.g. p = q */
            if (*count) buf_puts(b, ", ");
            char *rhs = expr_to_str(init); buf_printf(b, "%s = %s", acc, rhs); free(rhs); (*count)++; return;
        }
        int idx = 0;
        for (Member *m = t->sdef->members; m; m = m->next, idx++) {
            char *sub = xasprintf("%s.%s", acc, m->name);
            if (list && idx < list->nitems) init_assign_rec(b, m->type, list->items[idx], sub, count); else init_emit_zero(b, m->type, sub, count);
            free(sub);
        }
        return;
    }
    Expr *val = init; if (val && val->kind == EX_INIT_LIST) val = val->nitems > 0 ? val->items[0] : NULL;
    if (*count) buf_puts(b, ", ");
    if (val) { char *rhs = expr_to_str(val); buf_printf(b, "%s = %s", acc, rhs); free(rhs); } else buf_printf(b, "%s = 0", acc);
    (*count)++;
}
static char *init_assign_string(Var *v) {
    Buf b; buf_init(&b); int count = 0; init_assign_rec(&b, v->type, v->init, v->name, &count); return buf_take(&b);
}
static int is_simple_lvalue(Expr *e) {
    if (!e) return 0;
    return e->kind == EX_VAR || e->kind == EX_MEMBER || e->kind == EX_INDEX || e->kind == EX_DEREF;
}
/** One plain assignment is a control-flow `assign` node whose RHS is a separate data source.
 * Literal / arithmetic RHS becomes a `value` node; a pure call retains its callable kind. A
 * stdio input/output call is different: getchar() itself is the side-effecting control-flow IO
 * step (previous -> io.out -> next), and its value output points straight at the variable sink
 * (getchar.value -> ch.value). There is no separate "= ch" assignment node for this form. */
static int add_assignment_flow(GB *gb, int line, const char *lhs, Type *target_type, Expr *rhs, int *entry_out) {
    int source = gb->next_gid; cJSON *sn;
    int is_stdio_io = 0;
    if (rhs && rhs->kind == EX_CALL) {
        const char *ck = "process";
        if (rhs->builtin_id >= 0) { const BuiltinInfo *bi = builtin_by_id(rhs->builtin_id); if (bi && strcmp(bi->lib, "stdio.h") == 0) { ck = "io"; is_stdio_io = 1; } }
        else ck = "call";
        sn = add_node(gb, ck, line); char *txt = expr_to_str(rhs); add_str_field(sn, "stmt", txt); free(txt);
        if (!strcmp(ck, "call")) add_str_field(sn, "callee", rhs->name);
    } else {
        sn = add_node(gb, "value", line); add_expr_field(sn, "expr", rhs);
    }
    int target = gb->next_gid;
    if (is_stdio_io) {
        cJSON *vn = add_node(gb, "variable", line); add_str_field(vn, "expr", lhs);
        char *vt = target_type ? type_to_str(target_type) : NULL; add_str_field(vn, "targetType", vt ? vt : ""); free(vt);
        add_data_edge(gb, source, target);
        if (entry_out) *entry_out = source;
        return source;
    }
    cJSON *tn = add_node(gb, "assign", line); add_str_field(tn, "expr", lhs);
    char *tt = target_type ? type_to_str(target_type) : NULL; add_str_field(tn, "targetType", tt ? tt : ""); free(tt);
    add_data_edge(gb, source, target);
    if (entry_out) *entry_out = target;
    return target;
}
static void connect_exits(GB *gb, ExitList *ex, int target) { for (int i = 0; i < ex->n; i++) add_edge(gb, ex->v[i].gid, ex->v[i].port, target, "in"); }

static int emit_block(GB *gb, Stmt *blk, ExitList *out) {
    int entry = -1; ExitList pending; exits_init(&pending);
    for (Stmt *s = blk->list; s; s = s->next) {
        if (s->is_folded) continue;
        ExitList r; exits_init(&r);
        int re = emit_stmt(gb, s, &r);
        if (re < 0) { exits_free(&r); continue; }
        if (entry < 0) entry = re;
        connect_exits(gb, &pending, re); exits_free(&pending);
        pending = r;
    }
    *out = pending; return entry;
}

static char *for_init_string(Stmt *s) {
    Buf b; buf_init(&b);
    if (s->ninit_decls > 0) {
        for (int i = 0; i < s->ninit_decls; i++) {
            Var *v = s->init_decls[i];
            if (i) buf_puts(&b, ", ");
            if (i == 0) { char *d = type_decl(v->type, v->name); buf_puts(&b, d); free(d); }
            else buf_puts(&b, v->name);
            if (v->init) { buf_puts(&b, " = "); expr_print(&b, v->init, 2, 0); }
        }
    } else if (s->expr) expr_print(&b, s->expr, 0, 0);
    return buf_take(&b);
}

static int emit_stmt(GB *gb, Stmt *s, ExitList *out) {
    exits_init(out);
    if (s->is_folded || s->kind == ST_EMPTY) return -1;
    switch (s->kind) {
        case ST_BLOCK: return emit_block(gb, s, out);
        case ST_EMPTY: return -1;
        case ST_OPAQUE: {
            // Unsupported syntax is kept as an ordinary process step in the control chain. The
            // raw statement is preserved verbatim (spacing-normalized) for code regeneration.
            int gid = gb->next_gid; cJSON *n = add_node(gb, "process", s->line); s->gid = gid;
            add_str_field(n, "stmt", s->raw ? s->raw : "");
            exits_push(out, gid, "out"); return gid;
        }
        case ST_DECL: {
            int entry = -1; ExitList pending; exits_init(&pending);
            for (int i = 0; i < s->ndecls; i++) {
                Var *v = s->decls[i]; if (!v->init || v->init_hoisted) continue;
                int stmt_gid = -1, gid = add_assignment_flow(gb, s->line, v->name, v->type, v->init, &stmt_gid); v->init_gid = gid;
                if (entry < 0) entry = stmt_gid; connect_exits(gb, &pending, stmt_gid); exits_free(&pending);
                exits_push(&pending, gid, "out");
            }
            *out = pending; return entry;
        }
        case ST_EXPR: {
            Expr *e = s->expr; if (!e) return -1;
            if (e->kind == EX_ASSIGN && e->op == AOP_ASSIGN && is_simple_lvalue(e->l) && e->r) {
                char *lhs = expr_to_str(e->l); int stmt_gid = -1, gid = add_assignment_flow(gb, s->line, lhs, e->l->type, e->r, &stmt_gid); free(lhs);
                s->gid = gid; exits_push(out, gid, "out"); return stmt_gid;
            }
            const char *kind = "process";
            if (e->kind == EX_CALL) {
                if (e->builtin_id >= 0) { const BuiltinInfo *bi = builtin_by_id(e->builtin_id); if (bi && strcmp(bi->lib, "stdio.h") == 0) kind = "io"; }
                else kind = "call";
            }
            int gid = gb->next_gid; cJSON *n = add_node(gb, kind, s->line); s->gid = gid;
            char *txt = expr_to_str(e); add_str_field(n, "stmt", txt); free(txt);
            if (e->kind == EX_CALL && !strcmp(kind, "call")) add_str_field(n, "callee", e->name);
            exits_push(out, gid, "out"); return gid;
        }
        case ST_RETURN: { int gid = gb->next_gid; cJSON *n = add_node(gb, "return", s->line); s->gid = gid; add_expr_field(n, "expr", s->expr); return gid; }
        case ST_BREAK: { int gid = gb->next_gid; add_node(gb, "break", s->line); s->gid = gid; return gid; }
        case ST_CONTINUE: { int gid = gb->next_gid; add_node(gb, "continue", s->line); s->gid = gid; return gid; }
        case ST_IF: {
            int gid = gb->next_gid; cJSON *n = add_node(gb, "if", s->line); s->gid = gid;
            if (s->cond) add_expr_field(n, "cond", s->cond); else add_str_field(n, "cond", s->raw_cond ? s->raw_cond : "");
            Expr *cmpLhs = NULL, *cmpRhs = NULL; int lhsScan = 0; const char *logicOp = NULL;
            if (judgment_comparison(s->cond, &cmpLhs, &cmpRhs, &lhsScan, &logicOp)) {
                if (gb->nlogic >= gb->caplogic) { gb->caplogic = gb->caplogic ? gb->caplogic * 2 : 4; gb->logic = xrealloc(gb->logic, sizeof(PendingLogic) * (size_t)gb->caplogic); }
                PendingLogic *pl = &gb->logic[gb->nlogic++];
                pl->if_gid = gid; pl->line = s->line; pl->lhs = cmpLhs; pl->rhs = cmpRhs; pl->lhsScan = lhsScan; pl->external = expr_contains_call(cmpLhs) || expr_contains_call(cmpRhs); pl->op = logicOp;
            }
            ExitList tend, fend; exits_init(&tend); exits_init(&fend);
            int te = emit_stmt(gb, s->body, &tend);
            if (te >= 0) { add_edge(gb, gid, "true", te, "in"); exits_add_all(out, &tend); }
            else exits_push(out, gid, "true");
            exits_free(&tend);
            if (s->else_s) {
                int fe = emit_stmt(gb, s->else_s, &fend);
                if (fe >= 0) { add_edge(gb, gid, "false", fe, "in"); exits_add_all(out, &fend); }
                else exits_push(out, gid, "false");
            } else exits_push(out, gid, "false");
            exits_free(&fend); return gid;
        }
        case ST_WHILE: case ST_DOWHILE: {
            const char *kind = s->kind == ST_WHILE ? "while" : "dowhile";
            int gid = gb->next_gid; cJSON *n = add_node(gb, kind, s->line); s->gid = gid;
            add_expr_field(n, "cond", s->cond); add_expr_field(n, "breakIf", NULL);
            ExitList bend; int be = emit_stmt(gb, s->body, &bend);
            if (be >= 0) { add_edge(gb, gid, "body", be, "in"); connect_exits(gb, &bend, gid); }
            else add_edge(gb, gid, "body", gid, "in"); /* empty body: self edge is allowed only for this case */
            exits_free(&bend); exits_push(out, gid, "exit"); return gid;
        }
        case ST_FOR: {
            int gid = gb->next_gid; cJSON *n = add_node(gb, "for", s->line); s->gid = gid;
            char *init = for_init_string(s); add_str_field(n, "init", init); free(init);
            add_expr_field(n, "cond", s->cond); add_expr_field(n, "breakIf", NULL);
            /* The for header owns its step expression. No hidden breakIf and no external step node:
             * every statement in the body (including if (...) break;) stays an ordinary node. */
            add_expr_field(n, "step", s->step); s->step_gid = -1;
            ExitList bend; int be = emit_stmt(gb, s->body, &bend);
            if (be >= 0) { add_edge(gb, gid, "body", be, "in"); connect_exits(gb, &bend, gid); }
            else add_edge(gb, gid, "body", gid, "in");
            exits_free(&bend); exits_push(out, gid, "exit"); return gid;
        }
    }
    return -1;
}

static cJSON *build_function_graph(Program *p, Func *f, ErrList *errs) {
    (void)p; (void)errs;
    GB gb; memset(&gb, 0, sizeof(gb)); gb.f = f; gb.nodes = cJSON_CreateArray(); gb.edges = cJSON_CreateArray(); gb.dataEdges = cJSON_CreateArray(); gb.next_gid = 0;
    int sgid = gb.next_gid; add_node(&gb, "start", f->line); f->start_gid = sgid;
    ExitList pend; exits_init(&pend);
    int entry = f->body ? emit_stmt(&gb, f->body, &pend) : -1;
    if (entry >= 0) add_edge(&gb, sgid, "out", entry, "in");
    if (entry < 0) { int eg = gb.next_gid; add_node(&gb, "end", f->line); f->end_gid = eg; add_edge(&gb, sgid, "out", eg, "in"); exits_free(&pend); }
    else if (pend.n > 0) { int eg = gb.next_gid; add_node(&gb, "end", f->line); f->end_gid = eg; connect_exits(&gb, &pend, eg); exits_free(&pend); }
    else { f->end_gid = -1; exits_free(&pend); }
    /* Materialize scanf-in-condition as ordinary readable nodes appended after the original CFG
     * ids (so the VM's statement/gid correlation is untouched). The IF keeps its original source
     * expression for exact C roundtrip; the data graph drives the external-boolean rendering. */
    for (int li = 0; li < gb.nlogic; li++) {
        PendingLogic *pl = &gb.logic[li];
        int ioid = -1, leftSource = -1;
        char *ownerId = gid_str(&gb, pl->if_gid);
        if (pl->lhsScan) {
            ioid = gb.next_gid; cJSON *ion = add_node(&gb, "io", pl->line); char *sct = expr_to_str(pl->lhs); add_str_field(ion, "stmt", sct); free(sct);
            cJSON_AddBoolToObject(ion, "metaOnly", 1); cJSON_AddStringToObject(ion, "metaOwner", ownerId); leftSource = ioid;
        } else {
            leftSource = gb.next_gid; cJSON *lnode = add_node(&gb, "value", pl->line); add_expr_field(lnode, "expr", pl->lhs); cJSON_AddStringToObject(lnode, "metaOwner", ownerId);
        }
        int vid = gb.next_gid; cJSON *vn = add_node(&gb, "value", pl->line); add_expr_field(vn, "expr", pl->rhs); cJSON_AddStringToObject(vn, "metaOwner", ownerId);
        int lgid = gb.next_gid; cJSON *ln = add_node(&gb, "logic", pl->line); add_str_field(ln, "logicOp", pl->op);
        cJSON_AddStringToObject(ln, "resultType", "bool");
        cJSON_AddStringToObject(ln, "metaOwner", ownerId);
        cJSON_AddStringToObject(node_at(&gb, pl->if_gid), "displayMode", pl->external ? "external" : "internal");
        add_typed_data_edge(&gb, leftSource, "value", lgid, "lhs");
        add_typed_data_edge(&gb, vid, "value", lgid, "rhs");
        add_typed_data_edge(&gb, lgid, "bool", pl->if_gid, "bool");
        free(ownerId);
    }
    free(gb.logic);
    f->next_gid = gb.next_gid;
    cJSON *fj = cJSON_CreateObject(); cJSON_AddStringToObject(fj, "name", f->name);
    char *rt = type_to_str(f->ret); cJSON_AddStringToObject(fj, "ret", rt); free(rt);
    cJSON *pa = cJSON_CreateArray(); for (int i = 0; i < f->nparams; i++) { char *d = type_decl(f->params[i]->type, f->params[i]->name); cJSON_AddItemToArray(pa, cJSON_CreateString(d)); free(d); } cJSON_AddItemToObject(fj, "params", pa);
    cJSON *dl = cJSON_CreateArray(); for (int i = 0; i < f->ndecl_order; i++) { Var *dv = f->decl_order[i]; char *d = var_decl_str(dv, dv->init_hoisted || dv->storage == 3, 1); cJSON_AddItemToArray(dl, cJSON_CreateString(d)); free(d); } cJSON_AddItemToObject(fj, "decls", dl);
    cJSON_AddItemToObject(fj, "nodes", gb.nodes); cJSON_AddItemToObject(fj, "edges", gb.edges); cJSON_AddItemToObject(fj, "dataEdges", gb.dataEdges);
    cJSON_AddNumberToObject(fj, "line", f->line);
    return fj;
}

cJSON *graph_from_program(Program *p, ErrList *errs) {
    cJSON *g = cJSON_CreateObject();
    cJSON *globals = cJSON_CreateArray();
    for (int i = 0; i < p->nglobals; i++) { Var *v = p->globals[i]; if (v->storage != 2) continue; cJSON *o = cJSON_CreateObject(); char *d = var_decl_str(v, 1, 0); cJSON_AddStringToObject(o, "decl", d); free(d); cJSON_AddItemToArray(globals, o); }
    cJSON_AddItemToObject(g, "globals", globals);
    cJSON *structs = cJSON_CreateArray();
    for (int i = 0; i < p->nstructs; i++) {
        StructDef *sd = p->structs[i]; cJSON *o = cJSON_CreateObject(); cJSON_AddStringToObject(o, "tag", sd->tag); cJSON *ms = cJSON_CreateArray();
        for (Member *m = sd->members; m; m = m->next) { cJSON *mo = cJSON_CreateObject(); cJSON_AddStringToObject(mo, "name", m->name); char *ts = type_to_str(m->type); cJSON_AddStringToObject(mo, "type", ts); free(ts); char *d = type_decl(m->type, m->name); cJSON_AddStringToObject(mo, "decl", d); free(d); cJSON_AddItemToArray(ms, mo); }
        cJSON_AddItemToObject(o, "members", ms); cJSON_AddItemToArray(structs, o);
    }
    cJSON_AddItemToObject(g, "structs", structs);
    cJSON *typedefs = cJSON_CreateArray();
    for (int i = 0; i < p->ntypedefs; i++) { Type *t = p->typedefs[i].type; char *d = type_decl(t, p->typedefs[i].name); char *line = xasprintf("typedef %s;", d); cJSON_AddItemToArray(typedefs, cJSON_CreateString(line)); free(line); free(d); }
    cJSON_AddItemToObject(g, "typedefs", typedefs);
    cJSON *pp = cJSON_CreateObject(); cJSON *inc = cJSON_CreateArray(); for (int i = 0; i < p->nincludes; i++) cJSON_AddItemToArray(inc, cJSON_CreateString(p->includes[i])); cJSON_AddItemToObject(pp, "includes", inc);
    cJSON *def = cJSON_CreateArray(); for (int i = 0; i < p->ndefines; i++) { cJSON *o = cJSON_CreateObject(); cJSON_AddStringToObject(o, "name", p->defines[i].name); cJSON_AddStringToObject(o, "value", p->defines[i].value); cJSON_AddItemToArray(def, o); } cJSON_AddItemToObject(pp, "defines", def);
    cJSON_AddItemToObject(g, "preproc", pp);
    cJSON *funcs = cJSON_CreateArray(); cJSON *libfuncs = cJSON_CreateArray();
    for (int i = 0; i < p->nfuncs; i++) { Func *f = p->funcs[i]; if (!f->is_definition) continue; if (f->is_lib) cJSON_AddItemToArray(libfuncs, build_function_graph(p, f, errs)); else cJSON_AddItemToArray(funcs, build_function_graph(p, f, errs)); }
    cJSON_AddItemToObject(g, "functions", funcs);
    cJSON_AddItemToObject(g, "libraryFunctions", libfuncs);
    return g;
}

/* =========================================================================
 * Graph JSON -> C  (structural validator + recursive structured emitter)
 * ========================================================================= */
typedef struct GNode {
    char *id, *kind;
    char *stmt, *cond, *init, *step, *breakIf, *expr;
    int line, idx, reachable, active; /* active = connected (undirected) to the start's main component */
    int metaOnly; /* synthesized scanf step already represented inside the original IF condition */
    int out[7];                /* indexed by PortCode (1..6) */
} GNode;
typedef struct { int line; const char *nodeId; } LineOwner;
typedef struct { int from, to; } GValEdge;
typedef struct GFunc {
    char *name, *ret;
    char **params; int nparams;
    char **decls; int ndecls;
    GNode *nodes; int nn, start, end;
    GValEdge *vedges; int nvedges;
    cJSON *json;
} GFunc;
typedef struct { GFunc **f; int n; ErrList *errs; } GProg;
static int value_target(GFunc *g, int source);
static int value_source(GFunc *g, int target);

static int port_code(const char *p) {
    if (!p) return 0;
    if (!strcmp(p, "out")) return PORT_OUT; if (!strcmp(p, "true")) return PORT_TRUE; if (!strcmp(p, "false")) return PORT_FALSE;
    if (!strcmp(p, "body")) return PORT_BODY; if (!strcmp(p, "step")) return PORT_STEP; if (!strcmp(p, "exit")) return PORT_EXIT; return 0;
}
static int kind_valid(const char *k) {
    static const char *K[] = {"start","end","process","io","call","if","while","dowhile","for","return","break","continue","variable","value","assign","logic",NULL};
    for (int i = 0; K[i]; i++) if (!strcmp(k, K[i])) return 1; return 0;
}
static int port_allowed(const char *kind, int port) {
    if (!strcmp(kind, "start")) return port == PORT_OUT;
    if (!strcmp(kind, "process") || !strcmp(kind, "io") || !strcmp(kind, "call")) return port == PORT_OUT;
    if (!strcmp(kind, "assign")) return port == PORT_OUT;
    if (!strcmp(kind, "if")) return port == PORT_TRUE || port == PORT_FALSE;
    if (!strcmp(kind, "while") || !strcmp(kind, "dowhile")) return port == PORT_BODY || port == PORT_EXIT;
    if (!strcmp(kind, "for")) return port == PORT_BODY || port == PORT_STEP || port == PORT_EXIT;
    return 0;
}
static int port_required(const char *kind, int port) {
    if (!strcmp(kind, "for") && port == PORT_STEP) return 0;
    return port_allowed(kind, port);
}
static const char *kind_ports_desc(const char *kind) {
    if (!strcmp(kind, "start")) return "out";
    if (!strcmp(kind, "process") || !strcmp(kind, "io") || !strcmp(kind, "call")) return "out";
    if (!strcmp(kind, "assign")) return "out";
    if (!strcmp(kind, "if")) return "true, false";
    if (!strcmp(kind, "while") || !strcmp(kind, "dowhile")) return "body, exit";
    if (!strcmp(kind, "for")) return "body, step(可选), exit";
    if (!strcmp(kind, "variable")) return "(无控制端口；只可通过值连线接收函数返回值)";
    if (!strcmp(kind, "value")) return "(无控制端口；通过右侧 value 输出口向变量提供常量或表达式值)";
    return "(无)";
}
static const char *jstr(cJSON *o, const char *k) { cJSON *x = cJSON_GetObjectItemCaseSensitive(o, k); return cJSON_IsString(x) ? x->valuestring : ""; }
/* True only for a pure function-call expression `name(...)` (optionally ending with ';').
 * Used for value wires: `x = getchar();` may be compiled from a process node only when its stmt
 * really is a call producing a value, not an arbitrary assignment / expression. */
static int looks_like_call_text(const char *s) {
    while (*s == ' ' || *s == '\t' || *s == '\r' || *s == '\n') s++;
    const char *p = s;
    if (!((*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') || *p == '_')) return 0;
    p++; while ((*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') || (*p >= '0' && *p <= '9') || *p == '_') p++;
    while (*p == ' ' || *p == '\t') p++;
    if (*p != '(') return 0;
    int depth = 0; char quote = 0;
    for (; *p; p++) {
        if (quote) { if (*p == '\\' && p[1]) { p++; continue; } if (*p == quote) quote = 0; continue; }
        if (*p == '"' || *p == '\'') { quote = *p; continue; }
        if (*p == '(') depth++;
        else if (*p == ')') { depth--; if (depth == 0) { p++; break; } }
    }
    if (depth != 0) return 0;
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    if (*p == ';') { p++; while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++; }
    return *p == 0;
}
static void call_name_text(const char *s, char *out, size_t cap) {
    out[0] = 0; if (!cap) return; while (*s == ' ' || *s == '\t') s++; size_t n = 0;
    if (!((*s >= 'a' && *s <= 'z') || (*s >= 'A' && *s <= 'Z') || *s == '_')) return;
    while (n + 1 < cap && ((*s >= 'a' && *s <= 'z') || (*s >= 'A' && *s <= 'Z') || (*s >= '0' && *s <= '9') || *s == '_')) out[n++] = *s++;
    out[n] = 0;
}
/** Return 1 when callee is a known void function (user / library function from this graph or builtin). */
static int known_void_return(cJSON *root, const char *callee) {
    if (!root || !callee || !*callee) return 0;
    const char *arrays[] = {"functions", "libraryFunctions"};
    for (int a = 0; a < 2; a++) {
        cJSON *arr = cJSON_GetObjectItemCaseSensitive(root, arrays[a]); int n = cJSON_IsArray(arr) ? cJSON_GetArraySize(arr) : 0;
        for (int i = 0; i < n; i++) { cJSON *f = cJSON_GetArrayItem(arr, i); if (!strcmp(jstr(f, "name"), callee)) return !strcmp(jstr(f, "ret"), "void"); }
    }
    const BuiltinInfo *bi = builtin_find(callee); return bi && bi->ret && !strcmp(bi->ret, "void");
}

static int gparse_func(GFunc *g, cJSON *fj, ErrList *errs, int fi, cJSON *root) {
    memset(g, 0, sizeof(*g)); g->json = fj; g->start = g->end = -1;
    g->name = xstrdup(jstr(fj, "name")); g->ret = xstrdup(jstr(fj, "ret"));
    if (!*g->name || !*g->ret) { err_add(errs, 0, NULL, "函数 #%d 缺少 name 或 ret", fi); return 0; }
    cJSON *pa = cJSON_GetObjectItemCaseSensitive(fj, "params"); int np = cJSON_IsArray(pa) ? cJSON_GetArraySize(pa) : 0;
    g->nparams = np; g->params = xcalloc((size_t)(np > 0 ? np : 1), sizeof(char *));
    for (int i = 0; i < np; i++) { cJSON *x = cJSON_GetArrayItem(pa, i); g->params[i] = xstrdup(cJSON_IsString(x) ? x->valuestring : ""); }
    cJSON *da = cJSON_GetObjectItemCaseSensitive(fj, "decls"); int nd = cJSON_IsArray(da) ? cJSON_GetArraySize(da) : 0;
    g->ndecls = nd; g->decls = xcalloc((size_t)(nd > 0 ? nd : 1), sizeof(char *));
    for (int i = 0; i < nd; i++) { cJSON *x = cJSON_GetArrayItem(da, i); g->decls[i] = xstrdup(cJSON_IsString(x) ? x->valuestring : ""); }
    cJSON *na = cJSON_GetObjectItemCaseSensitive(fj, "nodes"); int nn = cJSON_IsArray(na) ? cJSON_GetArraySize(na) : 0;
    if (nn <= 0) { err_add(errs, 0, NULL, "函数 %s 没有节点", g->name); return 0; }
    g->nn = nn; g->nodes = xcalloc((size_t)nn, sizeof(GNode));
    int had_error = 0;
    for (int i = 0; i < nn; i++) {
        cJSON *j = cJSON_GetArrayItem(na, i); GNode *n = &g->nodes[i]; n->idx = i;
        n->id = xstrdup(jstr(j, "id")); n->kind = xstrdup(jstr(j, "kind"));
        n->stmt = xstrdup(jstr(j, "stmt")); n->cond = xstrdup(jstr(j, "cond")); n->init = xstrdup(jstr(j, "init"));
        n->step = xstrdup(jstr(j, "step")); n->breakIf = xstrdup(jstr(j, "breakIf")); n->expr = xstrdup(jstr(j, "expr"));
        cJSON *ln = cJSON_GetObjectItemCaseSensitive(j, "line"); n->line = cJSON_IsNumber(ln) ? ln->valueint : 0;
        n->metaOnly = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(j, "metaOnly"));
        for (int p = 0; p < 7; p++) n->out[p] = -1;
        if (!*n->id) { err_add(errs, n->line, NULL, "函数 %s 存在缺少 id 的节点", g->name); had_error = 1; }
        if (!kind_valid(n->kind)) { err_add(errs, n->line, n->id, "未知节点类型 kind='%s'", n->kind); had_error = 1; }
        if ((!strcmp(n->kind, "while") || !strcmp(n->kind, "dowhile") || !strcmp(n->kind, "for")) && *n->breakIf) { err_add(errs, n->line, n->id, "%s 节点不支持提前退出 breakIf：请把 if (...) break; 作为循环体内的普通 if / break 节点", n->kind); had_error = 1; }
        for (int j2 = 0; j2 < i; j2++) if (!strcmp(g->nodes[j2].id, n->id)) { err_add(errs, n->line, n->id, "节点 id 重复：%s", n->id); had_error = 1; }
        if (!strcmp(n->kind, "start")) { if (g->start >= 0) { err_add(errs, n->line, n->id, "函数 %s 有多个 start 节点", g->name); had_error = 1; } g->start = i; }
        if (!strcmp(n->kind, "end")) { if (g->end >= 0) { err_add(errs, n->line, n->id, "结构化校验失败：函数 %s 有多个 end 节点", g->name); had_error = 1; } g->end = i; }
    }
    if (g->start < 0) { err_add(errs, 0, NULL, "函数 %s 缺少 start 节点", g->name); had_error = 1; }
    /* Components: any node with no control or value path (in either direction) to the start's
     * component is a free blank-canvas fragment. Ignore the whole fragment for validation and
     * code generation, while preserving its original JSON (including ui x/y) for the client. */
    int *parent = xmalloc(sizeof(int) * (size_t)nn);
    for (int i = 0; i < nn; i++) parent[i] = i;
    #define G_FIND(a) ({ int _a=(a); while(parent[_a]!=_a){parent[_a]=parent[parent[_a]];_a=parent[_a];} _a; })
    #define G_UNION(a,b) do { int _a=G_FIND(a),_b=G_FIND(b); if(_a!=_b) parent[_a]=_b; } while(0)
    cJSON *ea = cJSON_GetObjectItemCaseSensitive(fj, "edges"); int ne = cJSON_IsArray(ea) ? cJSON_GetArraySize(ea) : 0;
    cJSON *va = cJSON_GetObjectItemCaseSensitive(fj, "dataEdges"); int nv = cJSON_IsArray(va) ? cJSON_GetArraySize(va) : 0;
    for (int pass = 0; pass < 2; pass++) {
        cJSON *aa = pass == 0 ? ea : va; int n2 = pass == 0 ? ne : nv;
        for (int i = 0; i < n2; i++) {
            cJSON *e = cJSON_GetArrayItem(aa, i); const char *from = jstr(e, "from"), *to = jstr(e, "to"); int a = -1, z = -1;
            for (int k = 0; k < nn; k++) { if (!strcmp(g->nodes[k].id, from)) a = k; if (!strcmp(g->nodes[k].id, to)) z = k; }
            if (a >= 0 && z >= 0) G_UNION(a, z);
        }
    }
    int mainRoot = g->start >= 0 ? G_FIND(g->start) : -1;
    for (int i = 0; i < nn; i++) g->nodes[i].active = mainRoot >= 0 && G_FIND(i) == mainRoot;
    #undef G_UNION
    #undef G_FIND
    free(parent);
    for (int i = 0; i < ne; i++) {
        cJSON *e = cJSON_GetArrayItem(ea, i); const char *from = jstr(e, "from"), *fp = jstr(e, "fromPort"), *to = jstr(e, "to"), *tp = jstr(e, "toPort");
        int fi2 = -1, ti = -1;
        for (int k = 0; k < nn; k++) { if (!strcmp(g->nodes[k].id, from)) fi2 = k; if (!strcmp(g->nodes[k].id, to)) ti = k; }
        if (!((fi2 >= 0 && g->nodes[fi2].active) || (ti >= 0 && g->nodes[ti].active))) continue; /* wholly ignored fragment */
        if (fi2 < 0) { err_add(errs, 0, from, "非法连线：from 节点 '%s' 不存在", from); had_error = 1; continue; }
        if (ti < 0) { err_add(errs, 0, from, "非法连线：to 节点 '%s' 不存在", to); had_error = 1; continue; }
        if (!strcmp(g->nodes[ti].kind, "variable") || !strcmp(g->nodes[ti].kind, "value")) { err_add(errs, g->nodes[ti].line, g->nodes[ti].id, "%s节点是无控制流的数据节点：请使用 value → value 的数据连线，不能把控制线接到它", !strcmp(g->nodes[ti].kind, "value") ? "值源" : "变量"); had_error = 1; continue; }
        GNode *fn = &g->nodes[fi2]; int pc = port_code(fp);
        if (pc == 0) { err_add(errs, fn->line, fn->id, "非法连线：%s 节点没有名为 '%s' 的控制出口（可用：%s）", fn->kind, fp, kind_ports_desc(fn->kind)); had_error = 1; continue; }
        if (!port_allowed(fn->kind, pc)) { err_add(errs, fn->line, fn->id, "非法连线：%s 节点没有控制出口 '%s'（可用：%s）", fn->kind, fp, kind_ports_desc(fn->kind)); had_error = 1; continue; }
        if (strcmp(tp, "in") != 0) { err_add(errs, fn->line, fn->id, "非法连线：目标端口必须是控制入口 'in'（条件端口外接为 P1）"); had_error = 1; continue; }
        if (!strcmp(g->nodes[ti].kind, "start")) { err_add(errs, fn->line, fn->id, "非法连线：不能连入 start 节点"); had_error = 1; continue; }
        if (fi2 == ti) {
            if (!((!strcmp(fn->kind, "while") || !strcmp(fn->kind, "dowhile") || !strcmp(fn->kind, "for")) && pc == PORT_BODY)) { err_add(errs, fn->line, fn->id, "非法连线：节点不能自连（空循环体的 loop.body → loop.in 除外）"); had_error = 1; }
            else if (fn->out[pc] >= 0) { err_add(errs, fn->line, fn->id, "非法连线：控制出口 '%s' 只能接一条线", fp); had_error = 1; }
            else fn->out[pc] = ti;
            continue;
        }
        if (fn->out[pc] >= 0) { err_add(errs, fn->line, fn->id, "非法连线：控制出口 '%s' 已经有连线（一个出口最多一条线）", fp); had_error = 1; continue; }
        fn->out[pc] = ti;
    }
    /* Value wires (`dataEdges`): call.value -> variable.value. They are NOT control edges and do
     * not affect reachability / CFG structure; they only make the call store its result into target. */
    for (int i = 0; i < nv; i++) {
        cJSON *ve = cJSON_GetArrayItem(va, i); const char *from = jstr(ve, "from"), *to = jstr(ve, "to");
        const char *fp = jstr(ve, "fromPort"), *tp = jstr(ve, "toPort"); int fi2 = -1, ti = -1;
        for (int k = 0; k < nn; k++) { if (!strcmp(g->nodes[k].id, from)) fi2 = k; if (!strcmp(g->nodes[k].id, to)) ti = k; }
        if (!((fi2 >= 0 && g->nodes[fi2].active) || (ti >= 0 && g->nodes[ti].active))) continue; /* wholly ignored fragment */
        if (fi2 < 0) { err_add(errs, 0, from, "非法值连线：from 节点 '%s' 不存在", from); had_error = 1; continue; }
        if (ti < 0) { err_add(errs, 0, from, "非法值连线：to 节点 '%s' 不存在", to); had_error = 1; continue; }
        GNode *fn = &g->nodes[fi2], *tn = &g->nodes[ti];
        if (!strcmp(fp, "value") && (!strcmp(tp, "lhs") || !strcmp(tp, "rhs")) && !strcmp(tn->kind, "logic")) {
            /* Numeric operands enter the right-pointing logic triangle. These edges are display /
             * roundtrip metadata and do not participate in legacy assignment value_target(). */
            if (strcmp(fn->kind, "value") && strcmp(fn->kind, "io") && strcmp(fn->kind, "call") && strcmp(fn->kind, "process")) { err_add(errs, fn->line, fn->id, "判等节点输入必须是数值或返回 int 的调用"); had_error = 1; }
            continue;
        }
        /* Boolean result edges: a triangle may drive an IF/for condition, or feed a boolean input
         * of a logical && / || / ! triangle. The frontend validates the operator family; the
         * backend keeps these as expression metadata (the live condition is written into cond). */
        if (!strcmp(fp, "bool") && !strcmp(fn->kind, "logic") &&
            ((!strcmp(tp, "bool") && (!strcmp(tn->kind, "if") || !strcmp(tn->kind, "for"))) ||
             ((!strcmp(tp, "lhs") || !strcmp(tp, "rhs")) && !strcmp(tn->kind, "logic")))) continue;
        if (strcmp(fp, "value") || strcmp(tp, "value")) { err_add(errs, fn->line, fn->id, "值连线端口必须是 value → value、value → lhs/rhs，或 logic.bool → if.bool"); had_error = 1; continue; }
        if (strcmp(tn->kind, "variable") && strcmp(tn->kind, "assign")) { err_add(errs, fn->line, fn->id, "值连线只能连接到变量节点或赋值节点（目标 %s 是 %s 节点）", tn->id, tn->kind); had_error = 1; continue; }
        if (!strcmp(fn->kind, "value") && !strcmp(tn->kind, "variable")) { err_add(errs, fn->line, fn->id, "常量 / 表达式值源请连接到赋值节点的左侧 value 输入口；变量节点仅保留给有返回值的函数调用直接赋值"); had_error = 1; continue; }
        if (!strcmp(tn->kind, "assign") && !*tn->expr) { err_add(errs, tn->line, tn->id, "赋值节点尚未选择目标变量 expr"); had_error = 1; continue; }
        if (!*tn->expr) { err_add(errs, tn->line, tn->id, "变量节点缺少变量名 expr"); had_error = 1; continue; }
        if (!strcmp(fn->kind, "value")) {
            const char *ex = fn->expr; while (*ex == ' ' || *ex == '\t' || *ex == '\r' || *ex == '\n') ex++;
            if (!*ex) { err_add(errs, fn->line, fn->id, "值源节点缺少常量或表达式 expr"); had_error = 1; continue; }
        } else if (strcmp(fn->kind, "call") && strcmp(fn->kind, "io") && strcmp(fn->kind, "process")) {
            err_add(errs, fn->line, fn->id, "只有有返回值的函数调用或值源节点才能通过 value 口赋值给变量（实际是 %s 节点）", fn->kind); had_error = 1; continue;
        } else {
            if (!strcmp(fn->kind, "process") && !looks_like_call_text(fn->stmt)) { err_add(errs, fn->line, fn->id, "只有有返回值的函数调用可以连接到变量节点：%s 不是纯函数调用", fn->stmt); had_error = 1; continue; }
            char cname[128]; call_name_text(fn->stmt, cname, sizeof(cname)); const char *callee = cname;
            if (known_void_return(root, callee)) { err_add(errs, fn->line, fn->id, "函数 %s 返回 void，没有可赋值的输出值，不能连接到变量节点", callee); had_error = 1; continue; }
        }
        int duplicate = 0; for (int k = 0; k < g->nvedges; k++) if (g->vedges[k].from == fi2) { duplicate = 1; break; }
        if (duplicate) { err_add(errs, fn->line, fn->id, "一个值源只能连接一个变量节点或赋值节点作为目标"); had_error = 1; continue; }
        g->vedges = xrealloc(g->vedges, sizeof(GValEdge) * (size_t)(g->nvedges + 1)); g->vedges[g->nvedges].from = fi2; g->vedges[g->nvedges].to = ti; g->nvedges++;
    }
    for (int i = 0; i < nn; i++) {
        GNode *n = &g->nodes[i];
        if (!n->active) continue;
        if (n->metaOnly) continue; /* synthesized call is materialized only in the external display projection */
        int vt = value_target(g, i);
        if ((!strcmp(n->kind, "call") || !strcmp(n->kind, "io") || !strcmp(n->kind, "process")) && vt >= 0 && !strcmp(g->nodes[vt].kind, "assign")) continue; // pure data-only RHS expression has no control successor
        for (int p = 1; p <= 6; p++) {
            if (port_required(n->kind, p) && n->out[p] < 0) { err_add(errs, n->line, n->id, "控制出口未接线：%s 节点的 '%s' 口必须连线", n->kind, port_name((PortCode)p)); had_error = 1; }
        }
    }
    if (had_error) return 0;
    /* reachability */
    int *queue = xmalloc(sizeof(int) * (size_t)nn); int qh = 0, qt = 0; g->nodes[g->start].reachable = 1; queue[qt++] = g->start;
    while (qh < qt) { int v = queue[qh++]; for (int p = 1; p <= 6; p++) { int w = g->nodes[v].out[p]; if (w >= 0 && !g->nodes[w].reachable) { g->nodes[w].reachable = 1; queue[qt++] = w; } } }
    free(queue);
    for (int i = 0; i < nn; i++) {
        GNode *n = &g->nodes[i]; int vt = value_target(g, i);
        if (n->active && !n->reachable && !n->metaOnly && strcmp(n->kind, "variable") && strcmp(n->kind, "value") && strcmp(n->kind, "logic") && !(vt >= 0 && !strcmp(g->nodes[vt].kind, "assign")))
            err_warn(errs, n->line, n->id, "节点不可达：%s（从 start 出发没有路径到达）", n->id);
    }
    /* §4.4-3/4: back edges must target an enclosing loop head; loop bodies have a single entry. */
    char **bset = xcalloc((size_t)nn, sizeof(char *));
    for (int i = 0; i < nn; i++) {
        GNode *L = &g->nodes[i]; if (!L->active || (strcmp(L->kind, "while") && strcmp(L->kind, "dowhile") && strcmp(L->kind, "for"))) continue;
        int bh = L->out[PORT_BODY]; if (bh < 0 || bh == i) continue;
        char *bs = xcalloc((size_t)nn, 1); int *q = xmalloc(sizeof(int) * (size_t)nn); int qh = 0, qt = 0; bs[bh] = 1; q[qt++] = bh;
        while (qh < qt) { int v = q[qh++]; if (v == i) continue; for (int p = 1; p <= 6; p++) { int w = g->nodes[v].out[p]; if (w >= 0 && !bs[w] && w != i) { bs[w] = 1; q[qt++] = w; } } }
        free(q); bset[i] = bs;
    }
    for (int i = 0; i < nn; i++) {
        GNode *L = &g->nodes[i]; if (!bset[i]) continue; char *bs = bset[i];
        for (int u = 0; u < nn; u++) if (g->nodes[u].active) for (int p = 1; p <= 6; p++) {
            int v = g->nodes[u].out[p]; if (v < 0) continue;
            if (bs[v] && !bs[u] && u != i) { err_add(errs, g->nodes[u].line, g->nodes[u].id, "结构化校验失败：循环体单入口被破坏——循环 %s 体内的节点 %s 有来自循环外部的入边（%s→%s）", L->id, g->nodes[v].id, g->nodes[u].id, g->nodes[v].id); }
            if (v == i && bs[u]) {
                for (int j = 0; j < nn; j++) if (j != i && bset[j] && bset[i][j] && bset[j][u]) { err_add(errs, g->nodes[u].line, g->nodes[u].id, "结构化校验失败：回边的 tail %s 位于内层循环 %s 内，却连回外层循环 %s 的头（回边只许连到本层循环头）", g->nodes[u].id, g->nodes[j].id, L->id); break; }
            }
        }
    }
    for (int i = 0; i < nn; i++) free(bset[i]); free(bset);
    if (errs->n - errs->warnings > 0) return 0;
    return 1;
}

typedef struct { GFunc *g; Buf *code; ErrList *errs; LineOwner *lo; int nlo, locap; int budget; int failed; } EC;
static int buf_line_no(Buf *b) { int n = 1; for (size_t i = 0; i < b->len; i++) if (b->data[i] == '\n') n++; return n; }
static void mark_owner(EC *ec, int line, GNode *n) { if (ec->nlo >= ec->locap) { ec->locap = ec->locap ? ec->locap * 2 : 64; ec->lo = xrealloc(ec->lo, sizeof(LineOwner) * (size_t)ec->locap); } ec->lo[ec->nlo].line = line; ec->lo[ec->nlo].nodeId = n->id; ec->nlo++; }
static void e_line(EC *ec, int indent, GNode *n, const char *fmt, ...) {
    if (n) mark_owner(ec, buf_line_no(ec->code), n);
    for (int i = 0; i < indent * 4; i++) buf_putc(ec->code, ' ');
    va_list ap; va_start(ap, fmt); va_list ap2; va_copy(ap2, ap);
    int need = vsnprintf(NULL, 0, fmt, ap); va_end(ap);
    char *tmp = xmalloc((size_t)need + 2); vsnprintf(tmp, (size_t)need + 1, fmt, ap2); va_end(ap2);
    buf_puts(ec->code, tmp); buf_putc(ec->code, '\n'); free(tmp);
}
static void emit_raw_line(EC *ec, const char *s, int indent) { for (int i = 0; i < indent * 4; i++) buf_putc(ec->code, ' '); buf_puts(ec->code, s); buf_putc(ec->code, '\n'); }
static void strip_trailing_semi(char *s) { size_t n = strlen(s); while (n > 0 && (s[n-1] == ' ' || s[n-1] == '\t' || s[n-1] == '\n' || s[n-1] == '\r')) s[--n] = 0; while (n > 0 && s[n-1] == ';') { s[--n] = 0; while (n > 0 && (s[n-1] == ' ' || s[n-1] == '\t')) s[--n] = 0; } }

static void bfs_dist(GFunc *g, int start, int stop, int *dist) {
    int nn = g->nn; for (int i = 0; i < nn; i++) dist[i] = -1;
    if (start < 0) return;
    int *q = xmalloc(sizeof(int) * (size_t)nn); int qh = 0, qt = 0; dist[start] = 0; q[qt++] = start;
    while (qh < qt) { int v = q[qh++]; if (v == stop && v != start) continue; if (v == stop) continue; for (int p = 1; p <= 6; p++) { int w = g->nodes[v].out[p]; if (w >= 0 && dist[w] < 0) { dist[w] = dist[v] + 1; q[qt++] = w; } } }
    free(q);
}
static int all_paths_terminal(GFunc *g, int start, int stop) {
    if (start < 0) return 1;
    /* Every path leaving `start` must end at return/break/continue, or keep looping forever
     * without ever reaching `stop`.  Statements BEFORE a return (e.g. printf(...); return 1;)
     * are normal intermediate nodes and must NOT make the whole branch look non-terminal.
     * Conversely a non-terminal dead end or any path to `stop` means this branch can fall
     * through to code outside the if, so it is not a terminating guard. */
    int nn = g->nn; char *seen = xcalloc((size_t)nn, 1); int *stack = xmalloc(sizeof(int) * (size_t)nn);
    int sp = 0; seen[start] = 1; stack[sp++] = start;
    while (sp > 0) {
        int v = stack[--sp];
        if (v == stop) { free(seen); free(stack); return 0; }
        const char *k = g->nodes[v].kind;
        if (!strcmp(k, "return") || !strcmp(k, "break") || !strcmp(k, "continue")) continue;
        int has_out = 0;
        for (int p = 1; p <= 6; p++) {
            int w = g->nodes[v].out[p]; if (w < 0) continue;
            has_out = 1;
            if (!seen[w]) { seen[w] = 1; stack[sp++] = w; }
        }
        if (!has_out) { free(seen); free(stack); return 0; }
    }
    free(seen); free(stack); return 1;
}
enum { JM_JOIN = 1, JM_GUARD_TRUE, JM_FALSE_TERM, JM_BOTH_TERM };
static int find_if_join(EC *ec, GNode *in, int cur, int stop, int t, int f, int *join, int *mode) {
    GFunc *g = ec->g; int nn = g->nn; int *dt = xmalloc(sizeof(int) * (size_t)nn), *df = xmalloc(sizeof(int) * (size_t)nn);
    bfs_dist(g, t, stop, dt); bfs_dist(g, f, stop, df);
    int best = -1, bmax = 1 << 30, bsum = 1 << 30;
    for (int i = 0; i < nn; i++) if (dt[i] >= 0 && df[i] >= 0) { int mx = dt[i] > df[i] ? dt[i] : df[i], sm = dt[i] + df[i]; if (mx < bmax || (mx == bmax && sm < bsum)) { bmax = mx; bsum = sm; best = i; } }
    (void)cur; int res = 1;
    if (best >= 0) { *join = best; *mode = JM_JOIN; }
    else if ((g->end >= 0 && dt[g->end] >= 0) || (g->end >= 0 && df[g->end] >= 0)) { *join = g->end; *mode = JM_JOIN; }
    else {
        int tt = all_paths_terminal(g, t, stop), ft = all_paths_terminal(g, f, stop);
        if (tt && ft) { *join = -1; *mode = JM_BOTH_TERM; }
        else if (tt) { *join = -1; *mode = JM_GUARD_TRUE; }
        else if (ft) { *join = -1; *mode = JM_FALSE_TERM; }
        else { err_add(ec->errs, in->line, in->id, "结构化校验失败：if 的两条分支没有汇合到同一节点，也没有以 return/break/continue 终结（找不到 join）"); *join = -1; *mode = 0; res = 0; }
    }
    free(dt); free(df); return res;
}
static int value_target(GFunc *g, int source) {
    for (int i = 0; i < g->nvedges; i++) if (g->vedges[i].from == source) return g->vedges[i].to;
    return -1;
}
static int value_source(GFunc *g, int target) {
    for (int i = 0; i < g->nvedges; i++) if (g->vedges[i].to == target) return g->vedges[i].from;
    return -1;
}

static int emit_chain(EC *ec, int cur, int stop, int indent, int loopDepth);
static int emit_if_stmt(EC *ec, int cur, int stop, int indent, int loopDepth, int as_else_if);

/* An outer JOIN branch may print its nested if as `else if` only when that if reaches the SAME
 * stop directly. If the nested if has a nearer join followed by more statements, those statements
 * belong only to the outer else path; hoisting them after `else if` would make the outer true
 * path execute them too. Terminating forms never fall through, so they are always direct. */
static int if_direct_to_stop(EC *ec, int cur, int stop) {
    GFunc *g = ec->g;
    if (cur < 0 || cur == stop || strcmp(g->nodes[cur].kind, "if")) return 0;
    GNode *n = &g->nodes[cur]; int t = n->out[PORT_TRUE], f = n->out[PORT_FALSE], join = -1, mode = 0;
    if (!find_if_join(ec, n, cur, stop, t, f, &join, &mode)) return 0;
    if (mode == JM_JOIN) return join == stop;
    if (mode == JM_GUARD_TRUE) return f == stop;
    return 1; /* FALSE_TERM / BOTH_TERM: no trailing statements in that branch */
}

/* Emit an if and everything after it through `stop`. A nested if occupying the whole else arm is
 * printed on the closing-brace line as `} else if (...) {`, preserving ordinary C if/else-if
 * chains instead of introducing `else { if (...) ... }`. */
static int emit_if_stmt(EC *ec, int cur, int stop, int indent, int loopDepth, int as_else_if) {
    GFunc *g = ec->g; GNode *n = &g->nodes[cur];
    if (!*n->cond) { err_add(ec->errs, n->line, n->id, "结构化校验失败：if 节点缺少 cond 条件表达式"); ec->failed = 1; return 0; }
    int t = n->out[PORT_TRUE], f = n->out[PORT_FALSE], join = -1, mode = 0;
    if (!find_if_join(ec, n, cur, stop, t, f, &join, &mode)) { ec->failed = 1; return 0; }
    e_line(ec, indent, n, as_else_if ? "} else if (%s) {" : "if (%s) {", n->cond);
    if (mode == JM_GUARD_TRUE) {
        emit_chain(ec, t, stop, indent + 1, loopDepth); if (ec->failed) return 0;
        if (f >= 0 && f != stop && !strcmp(g->nodes[f].kind, "if")) return emit_if_stmt(ec, f, stop, indent, loopDepth, 1);
        emit_raw_line(ec, "}", indent);
        emit_chain(ec, f, stop, indent, loopDepth);
        return !ec->failed;
    }
    if (mode == JM_FALSE_TERM || mode == JM_BOTH_TERM) {
        emit_chain(ec, t, stop, indent + 1, loopDepth); if (ec->failed) return 0;
        if (f >= 0 && f != stop && !strcmp(g->nodes[f].kind, "if")) return emit_if_stmt(ec, f, stop, indent, loopDepth, 1);
        emit_raw_line(ec, "} else {", indent);
        emit_chain(ec, f, stop, indent + 1, loopDepth); if (ec->failed) return 0;
        emit_raw_line(ec, "}", indent);
        return 1;
    }
    emit_chain(ec, t, join, indent + 1, loopDepth); if (ec->failed) return 0;
    if (f >= 0 && f != join && !strcmp(g->nodes[f].kind, "if") && if_direct_to_stop(ec, f, join)) {
        if (!emit_if_stmt(ec, f, join, indent, loopDepth, 1)) return 0;
    } else {
        emit_raw_line(ec, "} else {", indent);
        emit_chain(ec, f, join, indent + 1, loopDepth); if (ec->failed) return 0;
        emit_raw_line(ec, "}", indent);
    }
    emit_chain(ec, join, stop, indent, loopDepth);
    return !ec->failed;
}

static int emit_chain(EC *ec, int cur, int stop, int indent, int loopDepth) {
    GFunc *g = ec->g;
    while (cur >= 0 && cur != stop) {
        if (ec->failed) return 0;
        if (--ec->budget <= 0) { err_add(ec->errs, 0, NULL, "结构化校验失败：图结构存在非结构化环/无法还原（函数 %s）", g->name); ec->failed = 1; return 0; }
        GNode *n = &g->nodes[cur];
        if (n->reachable == 0) { /* still allow if reached through recursive path; mark */ n->reachable = 1; }
        if (!strcmp(n->kind, "end")) return 0;
        if (!strcmp(n->kind, "assign")) {
            if (!*n->expr) { err_add(ec->errs, n->line, n->id, "赋值节点尚未选择目标变量 expr"); ec->failed = 1; return 0; }
            int si = value_source(g, cur);
            if (si < 0) { err_add(ec->errs, n->line, n->id, "赋值节点缺少值来源：请把值源或函数返回值的 value 输出口连到左侧 value 输入口"); ec->failed = 1; return 0; }
            GNode *src = &g->nodes[si]; char *rhs = NULL;
            if (!strcmp(src->kind, "value")) rhs = xstrdup(src->expr);
            else if (!strcmp(src->kind, "call") || !strcmp(src->kind, "io") || !strcmp(src->kind, "process")) rhs = xstrdup(src->stmt);
            else { err_add(ec->errs, src->line, src->id, "赋值节点的值来源必须是值源或返回值的函数调用（实际是 %s）", src->kind); ec->failed = 1; return 0; }
            strip_trailing_semi(rhs);
            if (!*rhs) { err_add(ec->errs, src->line, src->id, "赋值节点的值来源为空"); ec->failed = 1; free(rhs); return 0; }
            e_line(ec, indent, n, "%s = %s;", n->expr, rhs); free(rhs);
            cur = n->out[PORT_OUT]; continue;
        }
        if (!strcmp(n->kind, "process") || !strcmp(n->kind, "io") || !strcmp(n->kind, "call")) {
            if (n->metaOnly) { cur = n->out[PORT_OUT]; continue; } /* already inside the following IF's original scanf condition */
            char *s = xstrdup(n->stmt); strip_trailing_semi(s);
            int vt = value_target(g, cur);
            if (vt >= 0 && !strcmp(g->nodes[vt].kind, "assign")) {
                // Consumed as the RHS expression of a control-flow assignment node. Its text is
                // emitted once there; skip this standalone producer if it is also on a control path.
                free(s); cur = n->out[PORT_OUT]; continue;
            } else if (vt >= 0) {
                /* call.value -> variable.value means: store the returned value into that variable.
                 * The variable node is a value sink, so it is consumed here without touching the
                 * control-flow successor (n->out[PORT_OUT]) used by normal call statements. */
                const char *vname = g->nodes[vt].expr;
                if (!*s) { err_add(ec->errs, n->line, n->id, "赋值连线错误：函数调用节点没有可赋值的调用表达式"); ec->failed = 1; free(s); return 0; }
                e_line(ec, indent, n, "%s = %s;", vname, s);
            } else if (!*s) e_line(ec, indent, n, ";");
            else e_line(ec, indent, n, "%s;", s);
            free(s); cur = n->out[PORT_OUT]; continue;
        }
        if (!strcmp(n->kind, "return")) {
            char *s = xstrdup(n->expr); strip_trailing_semi(s);
            if (*s) e_line(ec, indent, n, "return %s;", s); else e_line(ec, indent, n, "return;");
            free(s); return 0;
        }
        if (!strcmp(n->kind, "break")) { if (loopDepth <= 0) { err_add(ec->errs, n->line, n->id, "结构化校验失败：break 不在任何循环体内"); ec->failed = 1; return 0; } e_line(ec, indent, n, "break;"); return 0; }
        if (!strcmp(n->kind, "continue")) { if (loopDepth <= 0) { err_add(ec->errs, n->line, n->id, "结构化校验失败：continue 不在任何循环体内"); ec->failed = 1; return 0; } e_line(ec, indent, n, "continue;"); return 0; }
        if (!strcmp(n->kind, "if")) return emit_if_stmt(ec, cur, stop, indent, loopDepth, 0);
        if (!strcmp(n->kind, "while") || !strcmp(n->kind, "dowhile")) {
            int iswhile = !strcmp(n->kind, "while"); int bh = n->out[PORT_BODY];
            if (!*n->cond) { err_add(ec->errs, n->line, n->id, "结构化校验失败：%s 节点缺少 cond 条件表达式", n->kind); ec->failed = 1; return 0; }
            if (iswhile) e_line(ec, indent, n, "while (%s) {", n->cond); else e_line(ec, indent, n, "do {");
            // while / do-while early exit is a real if+break inside the body, never a hidden header field.
            if (bh != cur) { emit_chain(ec, bh, cur, indent + 1, loopDepth + 1); if (ec->failed) return 0; }
            if (iswhile) emit_raw_line(ec, "}", indent); else { char *tail = xasprintf("} while (%s);", n->cond); emit_raw_line(ec, tail, indent); free(tail); }
            cur = n->out[PORT_EXIT]; continue;
        }
        if (!strcmp(n->kind, "for")) {
            int ext = n->out[PORT_STEP]; char *stepd = NULL;
            if (ext >= 0) {
                if (strcmp(g->nodes[ext].kind, "process")) { err_add(ec->errs, n->line, n->id, "结构化校验失败：for 的 step 口只允许接一个 process 节点（实际是 %s）", g->nodes[ext].kind); ec->failed = 1; return 0; }
                if (g->nodes[ext].out[PORT_OUT] != cur) { err_add(ec->errs, n->line, g->nodes[ext].id, "结构化校验失败：for 的 step 节点 out 必须连回本 for 的 in 口"); ec->failed = 1; return 0; }
                stepd = xstrdup(g->nodes[ext].stmt); strip_trailing_semi(stepd);
            } else stepd = xstrdup(n->step ? n->step : "");
            char *initd = xstrdup(n->init ? n->init : ""); strip_trailing_semi(initd);
            char *condd = xstrdup(n->cond ? n->cond : ""); strip_trailing_semi(condd);
            e_line(ec, indent, n, "for (%s; %s; %s) {", initd, condd, stepd);
            int bh = n->out[PORT_BODY];
            if (bh != cur) { emit_chain(ec, bh, cur, indent + 1, loopDepth + 1); if (ec->failed) { free(stepd); free(initd); free(condd); return 0; } }
            emit_raw_line(ec, "}", indent);
            free(stepd); free(initd); free(condd);
            cur = n->out[PORT_EXIT]; continue;
        }
        err_add(ec->errs, n->line, n->id, "结构化校验失败：节点 %s (%s) 不能在此处顺序执行", n->id, n->kind); ec->failed = 1; return 0;
    }
    return 0;
}

static void emit_structs_types(cJSON *g, Buf *code, ErrList *errs) {
    cJSON *structs = cJSON_GetObjectItemCaseSensitive(g, "structs");
    if (cJSON_IsArray(structs)) {
        int n = cJSON_GetArraySize(structs);
        for (int i = 0; i < n; i++) {
            cJSON *s = cJSON_GetArrayItem(structs, i); const char *tag = jstr(s, "tag");
            if (!*tag) { err_add(errs, 0, NULL, "structs[%d] 缺少 tag", i); continue; }
            buf_printf(code, "struct %s {\n", tag);
            cJSON *ms = cJSON_GetObjectItemCaseSensitive(s, "members"); int nm = cJSON_IsArray(ms) ? cJSON_GetArraySize(ms) : 0;
            for (int j = 0; j < nm; j++) {
                cJSON *m = cJSON_GetArrayItem(ms, j); const char *decl = jstr(m, "decl"); const char *name = jstr(m, "name"); const char *type = jstr(m, "type");
                if (*decl) buf_printf(code, "    %s;\n", decl);
                else { if (!*type || !*name) { err_add(errs, 0, NULL, "struct %s 的成员缺少 name/type", tag); continue; } buf_printf(code, "    %s %s;\n", type, name); }
            }
            buf_puts(code, "};\n");
        }
    }
    cJSON *td = cJSON_GetObjectItemCaseSensitive(g, "typedefs");
    if (cJSON_IsArray(td)) { int n = cJSON_GetArraySize(td); for (int i = 0; i < n; i++) { cJSON *x = cJSON_GetArrayItem(td, i); if (cJSON_IsString(x)) buf_printf(code, "%s\n", x->valuestring); } }
}

static void emit_globals(cJSON *g, Buf *code) {
    cJSON *ga = cJSON_GetObjectItemCaseSensitive(g, "globals");
    if (!cJSON_IsArray(ga)) return;
    int n = cJSON_GetArraySize(ga);
    for (int i = 0; i < n; i++) { cJSON *o = cJSON_GetArrayItem(ga, i); const char *d = cJSON_IsString(o) ? o->valuestring : jstr(o, "decl"); if (*d) { buf_puts(code, d); if (d[strlen(d)-1] != ';') buf_putc(code, ';'); buf_putc(code, '\n'); } }
}

/* Free-canvas nodes are deliberately not executable. Keep them visible in the exported source
 * as ordinary block comments at EOF, while escaping anything that could terminate the comment. */
static void emit_block_comment_text(Buf *b, const char *s) {
    if (!s) return;
    for (; *s; s++) {
        if (*s == '\r' || *s == '\n' || *s == '\t') buf_putc(b, ' ');
        else if (*s == '*' && s[1] == '/') { buf_puts(b, "* /"); s++; }
        else if (*s == '/' && s[1] == '*') { buf_puts(b, "/ *"); s++; }
        else buf_putc(b, *s);
    }
}
static cJSON *graph_json_node(GFunc *g, const char *id) {
    cJSON *na = cJSON_GetObjectItemCaseSensitive(g->json, "nodes");
    int n = cJSON_IsArray(na) ? cJSON_GetArraySize(na) : 0;
    for (int i = 0; i < n; i++) { cJSON *o = cJSON_GetArrayItem(na, i); if (!strcmp(jstr(o, "id"), id)) return o; }
    return NULL;
}
static void emit_free_value_text(Buf *b, GFunc *g, GNode *src) {
    if (!strcmp(src->kind, "value") || !strcmp(src->kind, "variable")) emit_block_comment_text(b, src->expr);
    else if (!strcmp(src->kind, "io") || !strcmp(src->kind, "call") || !strcmp(src->kind, "process")) emit_block_comment_text(b, src->stmt);
    else emit_block_comment_text(b, src->kind);
}
static void emit_free_node_comment(Buf *code, GFunc *g, GNode *n) {
    buf_puts(code, "/* [free node "); emit_block_comment_text(code, g->name); buf_puts(code, " | ");
    emit_block_comment_text(code, n->id); buf_puts(code, " | "); emit_block_comment_text(code, n->kind); buf_puts(code, "] ");
    if (!strcmp(n->kind, "process") || !strcmp(n->kind, "io") || !strcmp(n->kind, "call")) {
        emit_block_comment_text(code, n->stmt);
        size_t l = strlen(n->stmt);
        if (!l || n->stmt[l - 1] != ';') buf_putc(code, ';');
    } else if (!strcmp(n->kind, "value") || !strcmp(n->kind, "variable")) {
        emit_block_comment_text(code, n->expr);
    } else if (!strcmp(n->kind, "logic")) {
        const char *op = jstr(graph_json_node(g, n->id), "logicOp"); emit_block_comment_text(code, *op ? op : "=");
    } else if (!strcmp(n->kind, "assign")) {
        emit_block_comment_text(code, n->expr); buf_puts(code, " = ");
        cJSON *va = cJSON_GetObjectItemCaseSensitive(g->json, "dataEdges"); int nv = cJSON_IsArray(va) ? cJSON_GetArraySize(va) : 0, found = 0;
        for (int i = 0; i < nv; i++) {
            cJSON *e = cJSON_GetArrayItem(va, i); if (strcmp(jstr(e, "to"), n->id) || strcmp(jstr(e, "fromPort"), "value")) continue;
            GNode *src = NULL;
            for (int k = 0; k < g->nn; k++) if (!strcmp(g->nodes[k].id, jstr(e, "from"))) { src = &g->nodes[k]; break; }
            if (src) { emit_free_value_text(code, g, src); found = 1; break; }
        }
        if (!found) buf_putc(code, '?');
        buf_putc(code, ';');
    } else if (!strcmp(n->kind, "if")) { buf_puts(code, "if ("); emit_block_comment_text(code, n->cond); buf_putc(code, ')'); }
    else if (!strcmp(n->kind, "while")) { buf_puts(code, "while ("); emit_block_comment_text(code, n->cond); buf_putc(code, ')'); }
    else if (!strcmp(n->kind, "dowhile")) { buf_puts(code, "do { ... } while ("); emit_block_comment_text(code, n->cond); buf_puts(code, ");"); }
    else if (!strcmp(n->kind, "for")) {
        buf_puts(code, "for ("); emit_block_comment_text(code, n->init); buf_puts(code, "; ");
        emit_block_comment_text(code, n->cond); buf_puts(code, "; "); emit_block_comment_text(code, n->step); buf_puts(code, ")");
    } else if (!strcmp(n->kind, "return")) { buf_puts(code, "return"); if (*n->expr) { buf_putc(code, ' '); emit_block_comment_text(code, n->expr); } buf_putc(code, ';'); }
    else if (!strcmp(n->kind, "break") || !strcmp(n->kind, "continue")) { emit_block_comment_text(code, n->kind); buf_putc(code, ';'); }
    else emit_block_comment_text(code, n->kind);
    buf_puts(code, " */\n");
}

static LineOwner *g_all_line_owners = NULL; static int g_all_line_owner_n = 0, g_all_line_owner_cap = 0;
int graph_to_code(cJSON *graph, char **out_code, ErrList *errs, cJSON **out_graph_opt) {
    if (!cJSON_IsObject(graph)) { err_add(errs, 0, NULL, "graph 必须是 JSON 对象"); return 0; }
    cJSON *ignored_graph = cJSON_CreateObject(), *ignored_funcs = cJSON_CreateArray();
    cJSON_AddItemToObject(ignored_graph, "functions", ignored_funcs);
    Buf code; buf_init(&code);
    cJSON *pp = cJSON_GetObjectItemCaseSensitive(graph, "preproc");
    cJSON *incs = pp ? cJSON_GetObjectItemCaseSensitive(pp, "includes") : NULL;
    if (cJSON_IsArray(incs)) { int n = cJSON_GetArraySize(incs); for (int i = 0; i < n; i++) { cJSON *x = cJSON_GetArrayItem(incs, i); if (!cJSON_IsString(x) || !*x->valuestring) continue; const char *name = x->valuestring; if (strchr(name, '.')) buf_printf(&code, "#include <%s>\n", name); else { const char *h = lib_header_for(name); if (h && *h) buf_printf(&code, "#include \"%s\"\n", h); else buf_printf(&code, "#include \"%s.h\"\n", name); } } }
    cJSON *defs = pp ? cJSON_GetObjectItemCaseSensitive(pp, "defines") : NULL;
    if (cJSON_IsArray(defs)) { int n = cJSON_GetArraySize(defs); for (int i = 0; i < n; i++) { cJSON *d = cJSON_GetArrayItem(defs, i); const char *name = jstr(d, "name"), *val = jstr(d, "value"); if (!*name) { err_add(errs, 0, NULL, "#define 缺少宏名"); continue; } if (*val) buf_printf(&code, "#define %s %s\n", name, val); else buf_printf(&code, "#define %s\n", name); } }
    emit_structs_types(graph, &code, errs);
    emit_globals(graph, &code);
    cJSON *fa = cJSON_GetObjectItemCaseSensitive(graph, "functions"); int nf = cJSON_IsArray(fa) ? cJSON_GetArraySize(fa) : 0;
    /* Function declarations (prototypes) belong at the beginning of the translation unit together
     * with the global variable declarations, before any definition. This also lets main or an
     * earlier function call a newly declared function whose definition page comes later. */
    int nprotos = 0;
    for (int fi = 0; fi < nf; fi++) {
        cJSON *fj = cJSON_GetArrayItem(fa, fi); const char *rn = jstr(fj, "ret"), *fn = jstr(fj, "name");
        /* main is the translation-unit entry point and is never called before its definition;
         * emitting a self-prototype above main is redundant. Keep prototypes for helper functions. */
        if (!*rn || !*fn || !strcmp(fn, "main")) continue;
        buf_printf(&code, "%s %s(", rn, fn);
        cJSON *pa = cJSON_GetObjectItemCaseSensitive(fj, "params"); int np = cJSON_IsArray(pa) ? cJSON_GetArraySize(pa) : 0;
        for (int pi = 0; pi < np; pi++) { if (pi) buf_puts(&code, ", "); cJSON *p = cJSON_GetArrayItem(pa, pi); buf_puts(&code, cJSON_IsString(p) ? p->valuestring : ""); }
        if (np == 0) buf_puts(&code, "void");
        buf_puts(&code, ");\n"); nprotos++;
    }
    if (nprotos) buf_putc(&code, '\n');
    GProg gp; memset(&gp, 0, sizeof(gp)); gp.errs = errs;
    int parse_failed = 0;
    for (int fi = 0; fi < nf; fi++) {
        GFunc *g = xcalloc(1, sizeof(GFunc));
        if (!gparse_func(g, cJSON_GetArrayItem(fa, fi), errs, fi, graph)) { parse_failed = 1; continue; }
        int has_ignored = 0; for (int k = 0; k < g->nn; k++) if (!g->nodes[k].active) { has_ignored = 1; break; }
        if (has_ignored) {
            cJSON *orig = cJSON_GetArrayItem(fa, fi), *ons = cJSON_GetObjectItemCaseSensitive(orig, "nodes");
            cJSON *igf = cJSON_CreateObject(), *ign = cJSON_CreateArray(), *ige = cJSON_CreateArray(), *igv = cJSON_CreateArray();
            cJSON_AddStringToObject(igf, "name", g->name); cJSON_AddItemToObject(igf, "nodes", ign);
            cJSON_AddItemToObject(igf, "edges", ige); cJSON_AddItemToObject(igf, "dataEdges", igv);
            for (int k = 0; k < g->nn; k++) if (!g->nodes[k].active) cJSON_AddItemToArray(ign, cJSON_Duplicate(cJSON_GetArrayItem(ons, k), 1));
            cJSON *oedges = cJSON_GetObjectItemCaseSensitive(orig, "edges");
            if (cJSON_IsArray(oedges)) for (int k = 0; k < cJSON_GetArraySize(oedges); k++) {
                cJSON *e = cJSON_GetArrayItem(oedges, k); const char *from = jstr(e, "from"), *to = jstr(e, "to"); int a = -1, z = -1;
                for (int u = 0; u < g->nn; u++) { if (!strcmp(g->nodes[u].id, from)) a = u; if (!strcmp(g->nodes[u].id, to)) z = u; }
                if (a >= 0 && z >= 0 && !g->nodes[a].active && !g->nodes[z].active) cJSON_AddItemToArray(ige, cJSON_Duplicate(e, 1));
            }
            cJSON *ovedges = cJSON_GetObjectItemCaseSensitive(orig, "dataEdges");
            if (cJSON_IsArray(ovedges)) for (int k = 0; k < cJSON_GetArraySize(ovedges); k++) {
                cJSON *e = cJSON_GetArrayItem(ovedges, k); const char *from = jstr(e, "from"), *to = jstr(e, "to"); int a = -1, z = -1;
                for (int u = 0; u < g->nn; u++) { if (!strcmp(g->nodes[u].id, from)) a = u; if (!strcmp(g->nodes[u].id, to)) z = u; }
                if (a >= 0 && z >= 0 && !g->nodes[a].active && !g->nodes[z].active) cJSON_AddItemToArray(igv, cJSON_Duplicate(e, 1));
            }
            cJSON_AddItemToArray(ignored_funcs, igf);
        }
        if (fi > 0) buf_putc(&code, '\n');
        buf_printf(&code, "%s %s(", g->ret, g->name);
        for (int i = 0; i < g->nparams; i++) { if (i) buf_puts(&code, ", "); buf_puts(&code, g->params[i]); }
        if (g->nparams == 0) buf_puts(&code, "void");
        buf_puts(&code, ") {\n");
        for (int i = 0; i < g->ndecls; i++) { buf_puts(&code, "    "); buf_puts(&code, g->decls[i]); if (strlen(g->decls[i]) == 0 || g->decls[i][strlen(g->decls[i]) - 1] != ';') buf_putc(&code, ';'); buf_putc(&code, '\n'); }
        EC ec; memset(&ec, 0, sizeof(ec)); ec.g = g; ec.code = &code; ec.errs = errs; ec.budget = g->nn * 64 + 200;
        int bodyHead = g->nodes[g->start].out[PORT_OUT];
        emit_chain(&ec, bodyHead, -1, 1, 0);
        if (!ec.failed && !parse_failed) buf_puts(&code, "}\n");
        else { buf_puts(&code, "}\n"); parse_failed = 1; }
        gp.f = xrealloc(gp.f, sizeof(GFunc *) * (size_t)(gp.n + 1)); gp.f[gp.n++] = g;
        for (int k = 0; k < ec.nlo; k++) {
            if (g_all_line_owner_n >= g_all_line_owner_cap) { g_all_line_owner_cap = g_all_line_owner_cap ? g_all_line_owner_cap * 2 : 128; g_all_line_owners = xrealloc(g_all_line_owners, sizeof(LineOwner) * (size_t)g_all_line_owner_cap); }
            g_all_line_owners[g_all_line_owner_n++] = ec.lo[k];
        }
        free(ec.lo);
    }
    if (parse_failed) { buf_free(&code); cJSON_Delete(ignored_graph); return 0; }
    if (errs->n - errs->warnings > 0) { buf_free(&code); cJSON_Delete(ignored_graph); return 0; }
    /* Keep every disconnected/free node in the exported .c as a block comment at EOF. These
     * components are intentionally non-executable; comments preserve what the user drew without
     * changing program behavior or the live/debug graph. */
    int wrote_free = 0;
    for (int gi = 0; gi < gp.n; gi++) {
        GFunc *g = gp.f[gi];
        for (int ni = 0; ni < g->nn; ni++) if (!g->nodes[ni].active) {
            if (!wrote_free) { buf_puts(&code, "\n/* ===== Free nodes (not connected to main flow) ===== */\n"); wrote_free = 1; }
            emit_free_node_comment(&code, g, &g->nodes[ni]);
        }
    }
    if (wrote_free) buf_putc(&code, '\n');
    /* self-check: generated code must parse */
    ErrList pe; err_init(&pe); Program *chk = parse_program(code.data, &pe);
    int pe_errs = pe.n - pe.warnings;
    if (pe_errs > 0) {
        for (int i = 0; i < pe.n; i++) { FlowError *e = &pe.items[i]; if (e->warning) continue; const char *nid = NULL; int bestline = -1;
            for (int k = 0; k < g_all_line_owner_n; k++) if (g_all_line_owners[k].line <= e->line && g_all_line_owners[k].line >= bestline) { bestline = g_all_line_owners[k].line; nid = g_all_line_owners[k].nodeId; }
            err_add(errs, e->line, nid, "节点语义自检失败：%s", e->msg); }
        err_free(&pe); buf_free(&code); cJSON_Delete(ignored_graph); return 0;
    }
    err_free(&pe); (void)chk;
    for (int i = 0; i < gp.n; i++) { GFunc *g = gp.f[i]; free(g->name); free(g->ret); for (int j = 0; j < g->nparams; j++) free(g->params[j]); free(g->params); for (int j = 0; j < g->ndecls; j++) free(g->decls[j]); free(g->decls); for (int j = 0; j < g->nn; j++) { free(g->nodes[j].id); free(g->nodes[j].kind); free(g->nodes[j].stmt); free(g->nodes[j].cond); free(g->nodes[j].init); free(g->nodes[j].step); free(g->nodes[j].breakIf); free(g->nodes[j].expr); } free(g->nodes); free(g->vedges); free(g); }
    free(gp.f); free(g_all_line_owners); g_all_line_owners = NULL; g_all_line_owner_n = g_all_line_owner_cap = 0;
    *out_code = buf_take(&code);
    if (out_graph_opt) *out_graph_opt = ignored_graph; else cJSON_Delete(ignored_graph);
    return 1;
}
