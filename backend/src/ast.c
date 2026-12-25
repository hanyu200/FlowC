#include "flowc.h"

static Type T_VOID = { TY_VOID, 1, 1, 0, 0, "void", NULL, 0, NULL };
static Type T_CHAR = { TY_INT, 1, 1, 8, 0, "char", NULL, 0, NULL };
static Type T_UCHAR = { TY_INT, 1, 1, 8, 1, "unsigned char", NULL, 0, NULL };
static Type T_SHORT = { TY_INT, 2, 2, 16, 0, "short", NULL, 0, NULL };
static Type T_USHORT = { TY_INT, 2, 2, 16, 1, "unsigned short", NULL, 0, NULL };
static Type T_INT = { TY_INT, 4, 4, 32, 0, "int", NULL, 0, NULL };
static Type T_UINT = { TY_INT, 4, 4, 32, 1, "unsigned int", NULL, 0, NULL };
static Type T_LONG = { TY_INT, 8, 8, 64, 0, "long", NULL, 0, NULL };
static Type T_ULONG = { TY_INT, 8, 8, 64, 1, "unsigned long", NULL, 0, NULL };
static Type T_LLONG = { TY_INT, 8, 8, 64, 0, "long long", NULL, 0, NULL };
static Type T_ULLONG = { TY_INT, 8, 8, 64, 1, "unsigned long long", NULL, 0, NULL };
static Type T_FLOAT = { TY_FLOAT, 4, 4, 32, 0, "float", NULL, 0, NULL };
static Type T_DOUBLE = { TY_FLOAT, 8, 8, 64, 0, "double", NULL, 0, NULL };

Type *type_void(void) { return &T_VOID; }
Type *type_int_bits(int bits, int is_unsigned, const char *name) {
    if (bits == 8 && !is_unsigned && strcmp(name, "char") == 0) return &T_CHAR;
    if (bits == 8 && is_unsigned) return &T_UCHAR;
    if (bits == 16) return is_unsigned ? &T_USHORT : &T_SHORT;
    if (bits == 32) return is_unsigned ? &T_UINT : &T_INT;
    if (bits == 64) {
        if (name && strstr(name, "long long")) return is_unsigned ? &T_ULLONG : &T_LLONG;
        return is_unsigned ? &T_ULONG : &T_LONG;
    }
    Type *t = xcalloc(1, sizeof(Type)); t->kind = TY_INT; t->bits = bits; t->is_unsigned = is_unsigned; t->name = xstrdup(name ? name : "int"); t->size = bits / 8; t->align = t->size; return t;
}
Type *type_float_basic(int is_double) { return is_double ? &T_DOUBLE : &T_FLOAT; }
Type *type_basic(int which, int is_unsigned) {
    switch (which) {
        case 0: return is_unsigned ? &T_UCHAR : &T_CHAR;
        case 1: return is_unsigned ? &T_USHORT : &T_SHORT;
        case 2: return is_unsigned ? &T_UINT : &T_INT;
        case 3: return is_unsigned ? &T_ULONG : &T_LONG;
        default: return is_unsigned ? &T_ULLONG : &T_LLONG;
    }
}
Type *type_ptr(Type *base) { Type *t = xcalloc(1, sizeof(Type)); t->kind = TY_PTR; t->size = 8; t->align = 8; t->base = base; return t; }
Type *type_array(Type *base, int len) { Type *t = xcalloc(1, sizeof(Type)); t->kind = TY_ARRAY; t->base = base; t->len = len; t->size = base->size * (len > 0 ? len : 0); t->align = base->align > 0 ? base->align : 1; return t; }
Type *type_struct(StructDef *sd) { if (!sd->self_type) { Type *t = xcalloc(1, sizeof(Type)); t->kind = TY_STRUCT; t->sdef = sd; t->size = sd->size; t->align = sd->align ? sd->align : 1; sd->self_type = t; } sd->self_type->size = sd->size; sd->self_type->align = sd->align; return sd->self_type; }
int type_is_int(Type *t) { return t && t->kind == TY_INT; }
int type_is_float(Type *t) { return t && t->kind == TY_FLOAT; }
int type_is_arith(Type *t) { return type_is_int(t) || type_is_float(t); }
int type_is_ptr(Type *t) { return t && (t->kind == TY_PTR || t->kind == TY_ARRAY); }
int type_is_scalar(Type *t) { return t && (t->kind == TY_INT || t->kind == TY_PTR || t->kind == TY_FLOAT); }
int type_equal(Type *a, Type *b) {
    if (a == b) return 1; if (!a || !b || a->kind != b->kind) return 0;
    switch (a->kind) {
        case TY_VOID: return 1;
        case TY_INT: return a->bits == b->bits && a->is_unsigned == b->is_unsigned;
        case TY_PTR: return type_equal(a->base, b->base);
        case TY_ARRAY: return a->len == b->len && type_equal(a->base, b->base);
        case TY_STRUCT: return a->sdef == b->sdef;
        case TY_FLOAT: return a->bits == b->bits;
    }
    return 0;
}
Type *type_decay(Type *t) { if (t && t->kind == TY_ARRAY) return type_ptr(t->base); return t; }
Type *type_promote(Type *t) {
    if (!t) return NULL;
    if (t->kind == TY_INT && t->bits < 32) return &T_INT;
    if (t->kind == TY_FLOAT && t->bits < 64) return &T_DOUBLE;
    if (t->kind == TY_ARRAY) return type_ptr(t->base);
    return t;
}
void type_usual(Type *a, Type *b, Type **res, Type **pa, Type **pb) {
    a = type_promote(a); b = type_promote(b);
    if (a && a->kind == TY_FLOAT || b && b->kind == TY_FLOAT) {
        Type *r = (a && a->kind == TY_FLOAT && a->bits == 64) || (b && b->kind == TY_FLOAT && b->bits == 64) ? &T_DOUBLE : &T_FLOAT;
        if (a && a->kind == TY_FLOAT) a = r;
        if (b && b->kind == TY_FLOAT) b = r;
        if (res) *res = r; if (pa) *pa = a; if (pb) *pb = b; return;
    }
    if (!a || a->kind != TY_INT) a = &T_ULONG;
    if (!b || b->kind != TY_INT) b = &T_ULONG;
    Type *r;
    if (a->is_unsigned == b->is_unsigned) r = a->bits >= b->bits ? a : b;
    else {
        Type *u = a->is_unsigned ? a : b; Type *s = a->is_unsigned ? b : a;
        if (u->bits >= s->bits) r = u;
        else if (s->bits > u->bits) r = s; /* LP64: signed larger can represent all unsigned smaller */
        else r = u;
    }
    if (res) *res = r; if (pa) *pa = a; if (pb) *pb = b;
}
static int align_up(int x, int a) { if (a <= 1) return x; return (x + a - 1) / a * a; }
void struct_finish(StructDef *sd) {
    int off = 0, mx = 1;
    for (Member *m = sd->members; m; m = m->next) {
        int al = m->type->align ? m->type->align : 1; off = align_up(off, al); m->offset = off; off += m->type->size; if (al > mx) mx = al;
    }
    sd->align = mx; sd->size = align_up(off, mx); if (sd->size == 0) sd->size = 1; sd->complete = 1;
    if (sd->self_type) { sd->self_type->size = sd->size; sd->self_type->align = sd->align; }
}
Member *struct_member(StructDef *sd, const char *name) { if (!sd) return NULL; for (Member *m = sd->members; m; m = m->next) if (strcmp(m->name, name) == 0) return m; return NULL; }

static void type_base_name(Type *t, Buf *b) {
    if (!t) { buf_puts(b, "void"); return; }
    if (t->kind == TY_VOID) buf_puts(b, "void");
    else if (t->kind == TY_INT) buf_puts(b, t->name ? t->name : "int");
    else if (t->kind == TY_FLOAT) buf_puts(b, t->bits == 64 ? "double" : "float");
    else if (t->kind == TY_STRUCT) buf_printf(b, "struct %s", t->sdef && t->sdef->tag ? t->sdef->tag : "?");
    else if (t->kind == TY_PTR) { type_base_name(t->base, b); buf_puts(b, " *"); }
    else if (t->kind == TY_ARRAY) { type_base_name(t->base, b); }
}
char *type_to_str(Type *t) {
    Buf b; buf_init(&b); if (!t) { buf_puts(&b, "void"); return buf_take(&b); }
    int dims[32], nd = 0; Type *u = t;
    while (u->kind == TY_ARRAY && nd < 32) { dims[nd++] = u->len; u = u->base; }
    type_base_name(u, &b);
    for (int i = 0; i < nd; i++) buf_printf(&b, "[%d]", dims[i]);
    return buf_take(&b);
}
char *type_decl(Type *t, const char *name) {
    Buf b; buf_init(&b);
    if (!t) { buf_printf(&b, "void %s", name ? name : ""); return buf_take(&b); }
    int dims[32], nd = 0; Type *u = t;
    while (u->kind == TY_ARRAY && nd < 32) { dims[nd++] = u->len; u = u->base; }
    int stars = 0; while (u->kind == TY_PTR) { stars++; u = u->base; }
    if (u->kind == TY_ARRAY) { /* pointer to array: fall back to a readable (rare) form */
        char *s = type_to_str(t); buf_printf(&b, "%s %s", s, name ? name : ""); free(s); return buf_take(&b);
    }
    type_base_name(u, &b); buf_putc(&b, ' ');
    for (int i = 0; i < stars; i++) buf_putc(&b, '*');
    if (name && *name) buf_puts(&b, name);
    for (int i = 0; i < nd; i++) buf_printf(&b, "[%d]", dims[i]);
    return buf_take(&b);
}

Func *program_find_func(Program *p, const char *name) { for (int i = 0; i < p->nfuncs; i++) if (strcmp(p->funcs[i]->name, name) == 0) return p->funcs[i]; return NULL; }
Var *program_add_global(Program *p, Var *v) {
    if (p->nglobals >= p->globalcap) { p->globalcap = p->globalcap ? p->globalcap * 2 : 16; p->globals = xrealloc(p->globals, sizeof(Var *) * (size_t)p->globalcap); }
    v->id = p->nglobals; p->globals[p->nglobals++] = v; return v;
}
void func_add_var(Func *f, Var *v) {
    if (f->nvars >= f->varcap) { f->varcap = f->varcap ? f->varcap * 2 : 16; f->vars = xrealloc(f->vars, sizeof(Var *) * (size_t)f->varcap); }
    v->id = f->nvars; f->vars[f->nvars++] = v;
}
StructDef *program_new_struct(Program *p, const char *tag, int line) {
    StructDef *sd = xcalloc(1, sizeof(StructDef)); sd->tag = xstrdup(tag); sd->line = line; sd->align = 1;
    if (p->nstructs >= p->structcap) { p->structcap = p->structcap ? p->structcap * 2 : 8; p->structs = xrealloc(p->structs, sizeof(StructDef *) * (size_t)p->structcap); }
    p->structs[p->nstructs++] = sd; return sd;
}
StructDef *program_find_struct(Program *p, const char *tag) { for (int i = 0; i < p->nstructs; i++) if (strcmp(p->structs[i]->tag, tag) == 0) return p->structs[i]; return NULL; }
void program_add_typedef(Program *p, const char *name, Type *t) {
    for (int i = 0; i < p->ntypedefs; i++) if (strcmp(p->typedefs[i].name, name) == 0) { p->typedefs[i].type = t; return; }
    if (p->ntypedefs >= p->typedefcap) { p->typedefcap = p->typedefcap ? p->typedefcap * 2 : 8; p->typedefs = xrealloc(p->typedefs, sizeof(TypedefEntry) * (size_t)p->typedefcap); }
    p->typedefs[p->ntypedefs].name = xstrdup(name); p->typedefs[p->ntypedefs].type = t; p->ntypedefs++;
}
Type *program_find_typedef(Program *p, const char *name) { for (int i = 0; i < p->ntypedefs; i++) if (strcmp(p->typedefs[i].name, name) == 0) return p->typedefs[i].type; return NULL; }

void expr_free(Expr *e) {
    if (!e) return;
    expr_free(e->l); expr_free(e->r); expr_free(e->third);
    for (int i = 0; i < e->nargs; i++) expr_free(e->args[i]);
    for (int i = 0; i < e->nitems; i++) expr_free(e->items[i]);
    free(e->args); free(e->items); free(e->name); free(e->member); free(e);
}
void program_free(Program *p) { (void)p; /* process-lifetime in server; freed on exit */ }
