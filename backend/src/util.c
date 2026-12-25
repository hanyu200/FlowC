#include "flowc.h"

void *xmalloc(size_t n) { void *p = malloc(n ? n : 1); if (!p) { fprintf(stderr, "out of memory\n"); exit(1); } return p; }
void *xcalloc(size_t n, size_t m) { void *p = calloc(n ? n : 1, m ? m : 1); if (!p) { fprintf(stderr, "out of memory\n"); exit(1); } return p; }
void *xrealloc(void *p, size_t n) { void *q = realloc(p, n ? n : 1); if (!q) { fprintf(stderr, "out of memory\n"); exit(1); } return q; }
char *xstrdup(const char *s) { if (!s) return NULL; size_t n = strlen(s); char *p = xmalloc(n + 1); memcpy(p, s, n + 1); return p; }
char *xstrndup(const char *s, size_t n) { char *p = xmalloc(n + 1); memcpy(p, s, n); p[n] = 0; return p; }
char *xasprintf(const char *fmt, ...) {
    va_list ap; va_start(ap, fmt); va_list ap2; va_copy(ap2, ap);
    int n = vsnprintf(NULL, 0, fmt, ap); va_end(ap);
    char *p = xmalloc((size_t)n + 1); vsnprintf(p, (size_t)n + 1, fmt, ap2); va_end(ap2); return p;
}

void buf_init(Buf *b) { b->cap = 64; b->len = 0; b->data = xmalloc(b->cap); b->data[0] = 0; }
void buf_free(Buf *b) { free(b->data); b->data = NULL; b->len = b->cap = 0; }
void buf_clear(Buf *b) { b->len = 0; if (b->data) b->data[0] = 0; }
static void buf_need(Buf *b, size_t extra) {
    if (!b->data) buf_init(b);
    if (b->len + extra + 1 > b->cap) {
        while (b->len + extra + 1 > b->cap) b->cap = b->cap ? b->cap * 2 : 64;
        b->data = xrealloc(b->data, b->cap);
    }
}
void buf_putc(Buf *b, char c) { buf_need(b, 1); b->data[b->len++] = c; b->data[b->len] = 0; }
void buf_putn(Buf *b, const char *s, size_t n) { buf_need(b, n); memcpy(b->data + b->len, s, n); b->len += n; b->data[b->len] = 0; }
void buf_puts(Buf *b, const char *s) { if (s) buf_putn(b, s, strlen(s)); }
void buf_printf(Buf *b, const char *fmt, ...) {
    va_list ap; va_start(ap, fmt); va_list ap2; va_copy(ap2, ap);
    int n = vsnprintf(NULL, 0, fmt, ap); va_end(ap);
    if (n < 0) { va_end(ap2); return; }
    buf_need(b, (size_t)n);
    vsnprintf(b->data + b->len, (size_t)n + 1, fmt, ap2); va_end(ap2); b->len += (size_t)n;
}
char *buf_take(Buf *b) { if (!b->data) buf_init(b); char *p = b->data; b->data = NULL; b->len = b->cap = 0; return p; }

void err_init(ErrList *e) { memset(e, 0, sizeof(*e)); }
void err_free(ErrList *e) { for (int i = 0; i < e->n; i++) { free(e->items[i].nodeId); free(e->items[i].msg); } free(e->items); memset(e, 0, sizeof(*e)); }
static void err_push(ErrList *e, int line, const char *nodeId, int warning, int blocking, const char *fmt, va_list ap) {
    if (e->n >= e->cap) { e->cap = e->cap ? e->cap * 2 : 8; e->items = xrealloc(e->items, sizeof(FlowError) * (size_t)e->cap); }
    FlowError *it = &e->items[e->n++];
    it->line = line; it->nodeId = nodeId ? xstrdup(nodeId) : NULL; it->warning = warning; it->blocking = blocking;
    va_list ap2; va_copy(ap2, ap);
    int n = vsnprintf(NULL, 0, fmt, ap); va_end(ap);
    it->msg = xmalloc((size_t)n + 1); vsnprintf(it->msg, (size_t)n + 1, fmt, ap2); va_end(ap2);
    if (warning) e->warnings++;
}
void err_add(ErrList *e, int line, const char *nodeId, const char *fmt, ...) { va_list ap; va_start(ap, fmt); err_push(e, line, nodeId, 0, 0, fmt, ap); va_end(ap); }
void err_warn(ErrList *e, int line, const char *nodeId, const char *fmt, ...) { va_list ap; va_start(ap, fmt); err_push(e, line, nodeId, 1, 0, fmt, ap); va_end(ap); }
void err_warn_blocking(ErrList *e, int line, const char *nodeId, const char *fmt, ...) { va_list ap; va_start(ap, fmt); err_push(e, line, nodeId, 1, 1, fmt, ap); va_end(ap); }
void err_move(ErrList *dst, ErrList *src) {
    for (int i = 0; i < src->n; i++) {
        if (dst->n >= dst->cap) { dst->cap = dst->cap ? dst->cap * 2 : 8; dst->items = xrealloc(dst->items, sizeof(FlowError) * (size_t)dst->cap); }
        dst->items[dst->n].line = src->items[i].line;
        dst->items[dst->n].nodeId = src->items[i].nodeId ? xstrdup(src->items[i].nodeId) : NULL;
        dst->items[dst->n].msg = xstrdup(src->items[i].msg);
        dst->items[dst->n].warning = src->items[i].warning;
        dst->items[dst->n].blocking = src->items[i].blocking;
        if (src->items[i].warning) dst->warnings++;
        dst->n++;
    }
    err_free(src);
}
