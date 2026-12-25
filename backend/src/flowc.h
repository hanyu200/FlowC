/* FlowC core definitions — shared by lexer, parser, graph and VM. */
#ifndef FLOWC_H
#define FLOWC_H

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <stdarg.h>
#include <ctype.h>
#include <setjmp.h>
#include <errno.h>

#include "cJSON.h"

/* ---------------- utility ---------------- */
void *xmalloc(size_t n);
void *xcalloc(size_t n, size_t m);
void *xrealloc(void *p, size_t n);
char *xstrdup(const char *s);
char *xstrndup(const char *s, size_t n);
char *xasprintf(const char *fmt, ...);

typedef struct { char *data; size_t len, cap; } Buf;
void buf_init(Buf *b);
void buf_free(Buf *b);
void buf_clear(Buf *b);
void buf_putc(Buf *b, char c);
void buf_puts(Buf *b, const char *s);
void buf_putn(Buf *b, const char *s, size_t n);
void buf_printf(Buf *b, const char *fmt, ...);
char *buf_take(Buf *b);

typedef struct { int line; char *nodeId; char *msg; int warning; int blocking; } FlowError;
typedef struct {
    FlowError *items; int n, cap; int warnings;
} ErrList;
void err_init(ErrList *e);
void err_free(ErrList *e);
void err_add(ErrList *e, int line, const char *nodeId, const char *fmt, ...);
void err_warn(ErrList *e, int line, const char *nodeId, const char *fmt, ...);
/* A warning that keeps the preview graph but forbids executing the program. */
void err_warn_blocking(ErrList *e, int line, const char *nodeId, const char *fmt, ...);
void err_move(ErrList *dst, ErrList *src);

/* ---------------- tokens ---------------- */
typedef enum {
    TK_EOF = 0, TK_ID, TK_NUM, TK_STR, TK_CHAR,
    /* keywords */
    TK_INT, TK_CHAR_KW, TK_VOID, TK_SHORT, TK_LONG, TK_UNSIGNED, TK_SIGNED,
    TK_STRUCT, TK_UNION, TK_ENUM, TK_TYPEDEF, TK_STATIC, TK_CONST, TK_VOLATILE,
    TK_EXTERN, TK_INLINE, TK_AUTO, TK_REGISTER, TK_RESTRICT, TK_FLOAT, TK_DOUBLE,
    TK_IF, TK_ELSE, TK_WHILE, TK_DO, TK_FOR, TK_BREAK, TK_CONTINUE, TK_RETURN,
    TK_SIZEOF, TK_SWITCH, TK_CASE, TK_DEFAULT, TK_GOTO, TK_TRUE, TK_FALSE, TK_NULL,
    /* punctuation */
    TK_LPAREN, TK_RPAREN, TK_LBRACE, TK_RBRACE, TK_LBRACKET, TK_RBRACKET,
    TK_SEMI, TK_COMMA, TK_DOT, TK_ARROW, TK_QUESTION, TK_COLON, TK_ELLIPSIS,
    TK_PLUS, TK_MINUS, TK_STAR, TK_SLASH, TK_PERCENT,
    TK_PLUSPLUS, TK_MINUSMINUS,
    TK_AMP, TK_PIPE, TK_CARET, TK_TILDE, TK_BANG,
    TK_ASSIGN, TK_EQ, TK_NE, TK_LT, TK_LE, TK_GT, TK_GE,
    TK_ANDAND, TK_OROR, TK_SHL, TK_SHR,
    TK_PLUSEQ, TK_MINUSEQ, TK_STAREQ, TK_SLASHEQ, TK_PERCENTEQ,
    TK_AMPEQ, TK_PIPEEQ, TK_CARETEQ, TK_SHLEQ, TK_SHREQ,
    TK_UNKNOWN
} TokKind;

typedef struct {
    TokKind kind; char *text; int line, col;
    uint64_t uval; int64_t ival;
    char *sval; int slen;      /* string literal decoded bytes / identifier text */
    int is_unsigned, is_long, is_longlong;
    double fval; int is_float; /* floating literal and its value */
} Token;

typedef struct {
    Token *t; int n, cap; int pos;
} TokenVec;

void tv_push(TokenVec *tv, Token t);
void tv_free(TokenVec *tv);
int lex_source(const char *src, TokenVec *out, ErrList *errs);

/* ---------------- types & AST ---------------- */
typedef enum { TY_VOID, TY_INT, TY_PTR, TY_ARRAY, TY_STRUCT, TY_FLOAT } TypeKind;
typedef struct Type Type;
typedef struct Member Member;
typedef struct StructDef StructDef;

struct Member {
    char *name; Type *type; int offset;
    Member *next;
};

struct StructDef {
    char *tag; Member *members, *members_tail;
    int size, align, complete;
    Type *self_type;
    int line;
    StructDef *next;
};

struct Type {
    TypeKind kind;
    int size, align;
    int bits; int is_unsigned;
    const char *name;          /* int/char/long ... for TY_INT */
    Type *base; int len;       /* ptr/array */
    StructDef *sdef;
};

Type *type_void(void);
Type *type_int_bits(int bits, int is_unsigned, const char *name);
Type *type_float_basic(int is_double);
Type *type_basic(int which, int is_unsigned);
Type *type_ptr(Type *base);
Type *type_array(Type *base, int len);
Type *type_struct(StructDef *sd);
int type_is_int(Type *t);
int type_is_float(Type *t);
int type_is_arith(Type *t);
int type_is_scalar(Type *t);
int type_is_ptr(Type *t);
int type_equal(Type *a, Type *b);
char *type_to_str(Type *t);
char *type_decl(Type *t, const char *name);
Type *type_decay(Type *t);
Type *type_promote(Type *t);
void type_usual(Type *a, Type *b, Type **res, Type **pa, Type **pb);
void struct_finish(StructDef *sd);
Member *struct_member(StructDef *sd, const char *name);

typedef enum {
    EX_INT, EX_CHAR, EX_STR, EX_VAR, EX_UNARY, EX_POSTFIX, EX_BINARY, EX_ASSIGN,
    EX_TERNARY, EX_COMMA, EX_CALL, EX_CAST, EX_SIZEOF_TYPE, EX_SIZEOF_EXPR,
    EX_MEMBER, EX_INDEX, EX_INIT_LIST, EX_NULL, EX_ADDR, EX_DEREF
} ExprKind;

/* unary / assign / binary op codes: use TokKind values plus these */
enum {
    UOP_PLUS = 1, UOP_MINUS, UOP_NOT, UOP_BNOT, UOP_PREINC, UOP_PREDEC,
    UOP_POSTINC, UOP_POSTDEC, UOP_ADDR, UOP_DEREF,
    AOP_ASSIGN, AOP_ADD, AOP_SUB, AOP_MUL, AOP_DIV, AOP_MOD,
    AOP_AND, AOP_OR, AOP_XOR, AOP_SHL, AOP_SHR
};

typedef struct Var Var;
typedef struct Func Func;
typedef struct Expr Expr;
typedef struct Stmt Stmt;

struct Var {
    char *name; Type *type;
    int storage;               /* 0 local 1 param 2 global 3 static local */
    Func *owner;
    Expr *init;
    int is_for_init;
    int line;
    int offset;                /* frame offset for local/param, absolute address for static/global */
    int id;                    /* index in globals or owner->vars */
    int address_assigned;
    int init_hoisted;          /* initializer emitted in decls/prologue */
    int init_gid;              /* graph node id for non-hoisted local initializer, -1 if none */
};

struct Func;

typedef struct Expr {
    ExprKind kind; Type *type; int line;
    int64_t ival; uint64_t uval; double fval; int lit_unsigned, lit_long, lit_longlong;
    int slen; int str_addr;      /* string literal address assigned by compiler */
    int op, is_arrow;
    Expr *l, *r, *third;
    char *name; char *member;
    Var *var;
    Expr **args; int nargs;
    Expr **items; int nitems;
    Type *cast_type;
    Func *callee; int builtin_id;
} Expr;

typedef enum {
    ST_BLOCK, ST_EXPR, ST_DECL, ST_IF, ST_WHILE, ST_DOWHILE, ST_FOR, ST_RETURN,
    ST_BREAK, ST_CONTINUE, ST_EMPTY, ST_OPAQUE
} StmtKind;

typedef struct Stmt {
    StmtKind kind; int line; struct Stmt *next;
    Stmt *body, *then_s, *else_s, *list;
    Expr *expr, *cond, *step, *breakIf, *expr2;
    char *raw;        /* original unsupported statement text for an opaque process node */
    char *raw_cond;   /* original condition text when an if header cannot be parsed but stays structured */
    Var **decls; int ndecls;
    Var **init_decls; int ninit_decls;
    /* graph/runtime ids assigned by graph builder */
    int gid;          /* node id for while/if/...; for step expr node for for */
    int step_gid;     /* external process node id for for-step, -1 if inline/empty */
    int end_gid;      /* block sequence id (not a node) */
    int is_folded;    /* folded into enclosing loop breakIf */
} Stmt;

typedef struct {
    char *name; Type *type;
} TypedefEntry;

typedef struct {
    char *name; char *value; int line;
} DefineEntry;

struct Func {
    char *name; Type *ret;
    Var **params; int nparams;
    Var **vars; int nvars, varcap;
    Stmt *body;
    int line;
    int is_definition, is_compiled, is_lib;
    int start_gid, end_gid, next_gid;
    Var **decl_order; int ndecl_order, decl_cap;
    /* codegen */
    struct Instr *code; int ncode, codecap; int frame_size;
    int index; int ntemp;
    Func *next;
};

typedef struct {
    Var **globals; int nglobals, globalcap;
    Func **funcs; int nfuncs, funccap;
    StructDef **structs; int nstructs, structcap;
    TypedefEntry *typedefs; int ntypedefs, typedefcap;
    DefineEntry *defines; int ndefines, defcap;
    char **includes; int nincludes, inc_cap;
    Func *current; /* parser state */
} Program;

Func *program_find_func(Program *p, const char *name);
Var *program_add_global(Program *p, Var *v);
void func_add_var(Func *f, Var *v);

/* ---------------- parser ---------------- */
typedef struct {
    int use_includes;          /* session: explicit includes only */
} ParseOptions;

Program *parse_program(const char *code, ErrList *errs);
/* preprocessor extraction (also used by graph from-code output) */
void extract_directives(const char *code, char ***includes, int *nincludes,
                        DefineEntry **defs, int *ndefs, char **clean, ErrList *errs);
void add_include(Program *p, const char *name);
int program_has_include(Program *p, const char *name);
void program_add_typedef(Program *p, const char *name, Type *t);
Type *program_find_typedef(Program *p, const char *name);
void program_add_define(Program *p, const char *name, const char *value);
StructDef *program_new_struct(Program *p, const char *tag, int line);
StructDef *program_find_struct(Program *p, const char *tag);
void expr_free(Expr *e);
void program_free(Program *p);

/* ---------------- printing ---------------- */
char *expr_to_str(Expr *e);
void expr_print(Buf *b, Expr *e, int parent_prec, int right);
char *var_decl_str(Var *v, int with_init, int with_static);
char *quote_c_string(const unsigned char *s, int len);

/* ---------------- graph ---------------- */
typedef struct BuiltinInfo {
    const char *name; const char *lib; const char *ret; const char *params;
    int id; int variadic;
} BuiltinInfo;
const BuiltinInfo *builtin_find(const char *name);
const BuiltinInfo *builtin_by_id(int id);
extern const BuiltinInfo BUILTINS[];
extern const int NBUILTINS;

/* AST -> graph JSON */
cJSON *graph_from_program(Program *p, ErrList *errs);
/* Validate and emit code from graph JSON */
int graph_to_code(cJSON *graph, char **out_code, ErrList *errs, cJSON **out_graph_opt);
/* helpers */
int graph_node_has_out(const char *kind, const char *port);

/* ---------------- VM ---------------- */
typedef enum {
    OP_NOP = 0, OP_PUSH, OP_PUSH_LOCAL, OP_PUSH_GLOBAL, OP_LOAD, OP_STORE, OP_DUP, OP_POP,
    OP_JMP, OP_JZ, OP_JNZ, OP_BIN, OP_UN, OP_CAST, OP_NEG,
    OP_CALL, OP_BUILTIN, OP_RET, OP_MEMCPY, OP_MEMSET0, OP_ADDROF_LOCAL, OP_ADDROF_GLOBAL,
    OP_DEACTIVATE, OP_ACTIVATE, OP_INIT_ZERO, OP_MEMCPY_FROM_STR, OP_NOP_END, OP_MARK_INIT
} OpCode;

typedef enum {
    BIN_ADD, BIN_SUB, BIN_MUL, BIN_DIV, BIN_MOD, BIN_AND, BIN_OR, BIN_XOR,
    BIN_SHL, BIN_SHR, BIN_EQ, BIN_NE, BIN_LT, BIN_LE, BIN_GT, BIN_GE
} BinOp;

typedef struct Instr {
    uint16_t op;
    int a, b, c;
    int64_t imm;
    Type *ty;
    Type *src_ty; /* source type for OP_CAST / OP_UN conversions */
    int target;
    /* stepping metadata */
    int gid;                 /* graph node id within the function, -1 internal */
    unsigned char end;       /* completes a graph node action */
    unsigned char edge;      /* single outgoing port for non-branch action terminators */
    unsigned char edge_zero; /* port if branch taken (zero) */
    unsigned char edge_nonzero;
    const char *phase;
    int line;
} Instr;

typedef enum {
    PORT_NONE = 0, PORT_OUT, PORT_TRUE, PORT_FALSE, PORT_BODY, PORT_STEP, PORT_EXIT
} PortCode;
const char *port_name(PortCode p);

typedef struct Frame {
    Func *fn; size_t base; int pc;
    uint8_t *init_flags; uint8_t *active;
    size_t ret_dst; int caller_gid;
} Frame;

#define VM_MEM_SIZE (8u * 1024u * 1024u)
#define VM_MAX_FRAMES 202
#define VM_MAX_STACK 65536
#define VM_STEP_LIMIT 100000

typedef struct VM VM;

typedef struct {
    char *nodeId; PortCode edge; char *nextNodeId; const char *phase;
    int funcDepth; /* depth of executing frame */
    Func *execFn;
} StepRecord;

struct VM {
    Program *prog;
    uint8_t *mem;
    size_t mem_size;
    size_t heap_start, heap_cur, heap_limit;
    size_t stack_ptr;
    uint64_t frame_base; /* unused */
    Frame frames[VM_MAX_FRAMES]; int nframes;
    int64_t stack[VM_MAX_STACK]; int sp;
    Buf out;
    Buf input;
    int input_pos;
    char err[512]; int has_error;
    char err_node[128]; const char *err_phase;
    uint64_t steps;      /* completed node actions */
    int done;
    uint64_t rng;
    int init_stage;
    StepRecord *history; int hist_n, hist_cap;
    int last_exec_depth; Func *last_exec_fn;
    char last_node[128]; char last_next[128]; PortCode last_edge; const char *last_phase;
    int stop_requested;
    Func *init_fn;
    uint8_t *baseline;          /* initial memory image for rewind */
    void *snap_cache;           /* previous variable fingerprints for changed[] */
    int cur_gid; Func *cur_fn;  /* diagnostics context */
    /* A just-returned frame is kept for exactly one snapshot step so the variable
     * panel can show its return value (especially useful in recursive calls). */
    Frame return_frame; int has_return_frame; uint64_t return_step; int64_t return_value;
};

/* compile AST(program with gids assigned) into bytecode */
int vm_compile(Program *p, ErrList *errs);
VM *vm_create(Program *p, ErrList *errs);
void vm_destroy(VM *vm);
int vm_set_input(VM *vm, const char *text);
int vm_append_input(VM *vm, const char *text);
cJSON *vm_snapshot(VM *vm);
void vm_step(VM *vm);        /* one action (in) */
void vm_step_over(VM *vm);
void vm_step_out(VM *vm);
void vm_run(VM *vm);
void vm_rewind(VM *vm, uint64_t target_steps);
void vm_reset(VM *vm);
void vm_runtime_error(VM *vm, const char *fmt, ...);

/* ---------------- builtin / libs / ai ---------------- */
void builtin_call(VM *vm, int id, int argc);
/* libs.c */
char *libs_list_json(void);
int libs_import_json(const char *json, char **out_name, ErrList *errs, int from_editor);
char *libs_get_json(const char *name);
int libs_delete(const char *name, ErrList *errs);
const char *lib_header_for(const char *name);
int libs_load_custom_for_program(Program *p, ErrList *errs, int depth);
/* Register builtin prototypes into program? builtins resolved in parser via builtin_find. */
/* ai.c */
int ai_chat(const char *system, const char *user, const char *api_key, char **out_text, char **out_err);
int ai_style(const char *body_json, char **out_json, char **out_err);

/* ---------------- http ---------------- */
int http_server(int port);

/* global flag for verbose logs */
extern int g_verbose;

#endif
