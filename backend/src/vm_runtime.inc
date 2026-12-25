/* Included at the end of vm.c — runtime (same translation unit as compiler). */

#include <math.h>
static int64_t norm_to(Type *t, int64_t v);
static double fp_bits_to_double(Type *t, int64_t v) {
    if (t && t->kind == TY_FLOAT && t->bits == 32) { uint32_t u = (uint32_t)v; float f = 0; memcpy(&f, &u, 4); return (double)f; }
    double d = 0; uint64_t u = (uint64_t)v; memcpy(&d, &u, 8); return d;
}
static int64_t double_to_fp_bits(Type *t, double d) {
    if (t && t->kind == TY_FLOAT && t->bits == 32) { float f = (float)d; uint32_t u = 0; memcpy(&u, &f, 4); return (int64_t)u; }
    uint64_t u = 0; memcpy(&u, &d, 8); return (int64_t)u;
}
static int64_t fp_cast(int64_t v, Type *src, Type *dst) {
    if (dst && dst->kind == TY_FLOAT) {
        double d = (src && src->kind == TY_FLOAT) ? fp_bits_to_double(src, v) : (src && src->is_unsigned ? (double)(uint64_t)v : (double)v);
        return double_to_fp_bits(dst, d);
    }
    if (src && src->kind == TY_FLOAT) {
        double d = fp_bits_to_double(src, v);
        if (dst && dst->kind == TY_INT && dst->is_unsigned) return (int64_t)(uint64_t)d;
        return (int64_t)d;
    }
    return dst ? norm_to(dst, v) : v;
}

const char *port_name(PortCode p) {
    switch (p) { case PORT_OUT: return "out"; case PORT_TRUE: return "true"; case PORT_FALSE: return "false"; case PORT_BODY: return "body"; case PORT_STEP: return "step"; case PORT_EXIT: return "exit"; default: return NULL; }
}
void vm_runtime_error(VM *vm, const char *fmt, ...) {
    if (vm->has_error) return;
    char buf[480]; va_list ap; va_start(ap, fmt); vsnprintf(buf, sizeof(buf), fmt, ap); va_end(ap);
    snprintf(vm->err, sizeof(vm->err), "%s", buf); vm->has_error = 1;
    if (vm->cur_fn && vm->cur_gid >= 0) snprintf(vm->err_node, sizeof(vm->err_node), "%s#%d", vm->cur_fn->name, vm->cur_gid); else vm->err_node[0] = 0;
}
static int mem_ok(VM *vm, int64_t addr, size_t n) { return addr >= 0x1000 && (uint64_t)addr <= vm->mem_size && n <= vm->mem_size - (uint64_t)addr; }
static int g_cur_op = -1;
static inline void pushv(VM *vm, int64_t v) { if (vm->sp >= VM_MAX_STACK) { vm_runtime_error(vm, "运行时错误：操作数栈溢出（op=%d）", g_cur_op); return; } vm->stack[vm->sp++] = v; }
static inline int64_t popv(VM *vm) { if (vm->sp <= 0) { vm_runtime_error(vm, "运行时错误：操作数栈下溢（op=%d）", g_cur_op); return 0; } return vm->stack[--vm->sp]; }

static int64_t norm_to(Type *t, int64_t v) {
    if (!t || t->kind == TY_PTR) return v;
    if (t->kind != TY_INT) return v;
    int bits = t->bits; if (bits <= 0 || bits >= 64) return v;
    uint64_t mask = (1ULL << bits) - 1; uint64_t u = (uint64_t)v & mask;
    if (!t->is_unsigned && (u & (1ULL << (bits - 1)))) u |= ~mask;
    return (int64_t)u;
}
static int64_t read_scalar(VM *vm, int64_t addr, Type *t) {
    if (!t) return 0;
    if (t->kind == TY_PTR) { if (!mem_ok(vm, addr, 8)) { vm_runtime_error(vm, "运行时错误：解引用非法地址 0x%llx", (unsigned long long)addr); return 0; } uint64_t p = 0; memcpy(&p, vm->mem + addr, 8); return (int64_t)p; }
    if (t->kind == TY_FLOAT) {
        if (!mem_ok(vm, addr, (size_t)t->size)) { vm_runtime_error(vm, "运行时错误：解引用非法地址 0x%llx", (unsigned long long)addr); return 0; }
        if (t->bits == 32) { uint32_t u = 0; memcpy(&u, vm->mem + addr, 4); return (int64_t)u; }
        uint64_t u = 0; memcpy(&u, vm->mem + addr, 8); return (int64_t)u;
    }
    if (t->kind != TY_INT) return 0;
    if (!mem_ok(vm, addr, (size_t)t->size)) { vm_runtime_error(vm, "运行时错误：解引用非法地址 0x%llx", (unsigned long long)addr); return 0; }
    switch (t->size) {
        case 1: { if (t->is_unsigned) { uint8_t x; memcpy(&x, vm->mem + addr, 1); return x; } int8_t x; memcpy(&x, vm->mem + addr, 1); return x; }
        case 2: { if (t->is_unsigned) { uint16_t x; memcpy(&x, vm->mem + addr, 2); return x; } int16_t x; memcpy(&x, vm->mem + addr, 2); return x; }
        case 4: { if (t->is_unsigned) { uint32_t x; memcpy(&x, vm->mem + addr, 4); return x; } int32_t x; memcpy(&x, vm->mem + addr, 4); return x; }
        default: { uint64_t x; memcpy(&x, vm->mem + addr, 8); return (int64_t)x; }
    }
}
static void write_scalar(VM *vm, int64_t addr, Type *t, int64_t v) {
    if (!t) return;
    if (t->kind == TY_PTR) { if (!mem_ok(vm, addr, 8)) { vm_runtime_error(vm, "运行时错误：写入非法地址 0x%llx", (unsigned long long)addr); return; } uint64_t x = (uint64_t)v; memcpy(vm->mem + addr, &x, 8); return; }
    if (t->kind == TY_FLOAT) {
        if (!mem_ok(vm, addr, (size_t)t->size)) { vm_runtime_error(vm, "运行时错误：写入非法地址 0x%llx", (unsigned long long)addr); return; }
        if (t->bits == 32) { uint32_t u = (uint32_t)v; memcpy(vm->mem + addr, &u, 4); } else { uint64_t u = (uint64_t)v; memcpy(vm->mem + addr, &u, 8); }
        return;
    }
    if (t->kind != TY_INT) return;
    if (!mem_ok(vm, addr, (size_t)t->size)) { vm_runtime_error(vm, "运行时错误：写入非法地址 0x%llx", (unsigned long long)addr); return; }
    uint64_t u = (uint64_t)v;
    switch (t->size) { case 1: { uint8_t x = (uint8_t)u; memcpy(vm->mem + addr, &x, 1); break; } case 2: { uint16_t x = (uint16_t)u; memcpy(vm->mem + addr, &x, 2); break; } case 4: { uint32_t x = (uint32_t)u; memcpy(vm->mem + addr, &x, 4); break; } default: { uint64_t x = u; memcpy(vm->mem + addr, &x, 8); break; } }
}

static int vm_push_frame(VM *vm, Func *fn, size_t ret_dst) {
    if (vm->nframes >= VM_MAX_FRAMES - 1) { vm_runtime_error(vm, "运行时错误：递归过深（超过 200 帧）"); return -1; }
    size_t fsz = (size_t)fn->frame_size;
    if (vm->stack_ptr < vm->heap_cur + fsz + 1024) { vm_runtime_error(vm, "运行时错误：栈溢出（栈与堆相撞）"); return -1; }
    size_t base = vm->stack_ptr - fsz;
    Frame *f = &vm->frames[vm->nframes];
    memset(f, 0, sizeof(*f)); f->fn = fn; f->base = base; f->pc = 0; f->ret_dst = ret_dst;
    f->init_flags = xcalloc((size_t)(fn->nvars > 0 ? fn->nvars : 1), 1);
    f->active = xcalloc((size_t)(fn->nvars > 0 ? fn->nvars : 1), 1);
    for (int i = 0; i < fn->nvars; i++) {
        Var *v = fn->vars[i];
        if (v->storage == 1) { f->init_flags[v->id] = 1; f->active[v->id] = 1; }
        else if (v->storage == 0) { if (v->is_for_init) { f->active[v->id] = 0; f->init_flags[v->id] = 0; } else { f->active[v->id] = 1; f->init_flags[v->id] = 0; } }
    }
    vm->nframes++; vm->stack_ptr = base; return vm->nframes - 1;
}
static void vm_pop_frame(VM *vm) {
    Frame *f = &vm->frames[vm->nframes - 1]; size_t restore = f->base + (size_t)f->fn->frame_size;
    free(f->init_flags); free(f->active); f->init_flags = f->active = NULL;
    vm->nframes--; vm->stack_ptr = restore;
}
static void vm_clear_return_frame(VM *vm) {
    if (!vm || !vm->has_return_frame) return;
    free(vm->return_frame.init_flags); free(vm->return_frame.active);
    vm->return_frame.init_flags = vm->return_frame.active = NULL;
    vm->has_return_frame = 0;
}
/* Move the popped frame's metadata and local-snapshot flags into VM's one-step ghost slot.
 * The caller's stack memory is not cleared, so local/array/struct values stay readable in this snapshot. */
static void vm_keep_return_frame(VM *vm, Frame *f, int64_t value) {
    vm_clear_return_frame(vm);
    vm->return_frame = *f;
    f->init_flags = f->active = NULL; /* ownership transferred; vm_pop_frame will free(NULL) */
    vm->return_value = value;
    vm->return_step = vm->steps + 1; /* vm_do_action increments steps after this return node */
    vm->has_return_frame = 1;
}

static void out_putn(VM *vm, const char *s, size_t n) { if (!s || !n) return; if (vm->out.data == NULL) buf_init(&vm->out); buf_putn(&vm->out, s, n); }
static void out_putc(VM *vm, char c) { if (!vm->out.data) buf_init(&vm->out); buf_putc(&vm->out, c); }
static int64_t heap_alloc(VM *vm, uint64_t size) {
    uint64_t total = size + 16; uint64_t addr = (vm->heap_cur + 15) & ~15ULL;
    if (addr + total > vm->heap_limit || addr + total < addr) return 0;
    uint64_t stored = size; memcpy(vm->mem + addr, &stored, 8);
    vm->heap_cur = (size_t)(addr + total); return (int64_t)(addr + 16);
}
static void vm_write_bytes(VM *vm, int64_t addr, const void *src, size_t n) {
    if (!mem_ok(vm, addr, n)) { vm_runtime_error(vm, "运行时错误：写入非法地址 0x%llx", (unsigned long long)addr); return; }
    memcpy(vm->mem + addr, src, n);
}
static int cstr_len(VM *vm, int64_t addr, size_t cap) {
    if (!mem_ok(vm, addr, 0) || addr < 0x1000) { vm_runtime_error(vm, "运行时错误：非法字符串指针 0x%llx", (unsigned long long)addr); return -1; }
    size_t n = 0; if (cap == 0) cap = (size_t)(vm->mem_size - (uint64_t)addr);
    while (n < cap && addr + (int64_t)n < (int64_t)vm->mem_size && vm->mem[addr + (int64_t)n] != 0) n++;
    return (int)n;
}

/* formatted output for printf family. argi points to first variadic arg index in args[]. */
static int format_into(VM *vm, Buf *out, int64_t fmtaddr, int64_t *args, int argc, int argi) {
    if (!mem_ok(vm, fmtaddr, 1)) { vm_runtime_error(vm, "运行时错误：printf 格式串地址非法 0x%llx", (unsigned long long)fmtaddr); return -1; }
    int64_t p = fmtaddr; int total = 0;
    while (p < (int64_t)vm->mem_size && vm->mem[p]) {
        char c = (char)vm->mem[p++]; if (c != '%') { buf_putc(out, c); total++; continue; }
        if (!vm->mem[p]) { buf_putc(out, '%'); total++; break; }
        if (vm->mem[p] == '%') { buf_putc(out, '%'); total++; p++; continue; }
        char spec[160]; int si = 0; spec[si++] = '%';
        while (vm->mem[p] == '-' || vm->mem[p] == '+' || vm->mem[p] == ' ' || vm->mem[p] == '#' || vm->mem[p] == '0') { if (si < 140) spec[si++] = (char)vm->mem[p]; p++; }
        if (vm->mem[p] == '*') { p++; long w = 0; if (argi < argc) w = (int)args[argi++]; si += snprintf(spec + si, sizeof(spec) - (size_t)si, "%ld", w); }
        else while (isdigit((unsigned char)vm->mem[p])) { if (si < 140) spec[si++] = (char)vm->mem[p]; p++; }
        if (vm->mem[p] == '.') { spec[si++] = (char)vm->mem[p++]; if (vm->mem[p] == '*') { p++; long w = 0; if (argi < argc) w = (int)args[argi++]; si += snprintf(spec + si, sizeof(spec) - (size_t)si, "%ld", w); } else while (isdigit((unsigned char)vm->mem[p])) { if (si < 140) spec[si++] = (char)vm->mem[p]; p++; } }
        int lng = 0;
        while (vm->mem[p] == 'h' || vm->mem[p] == 'l' || vm->mem[p] == 'z' || vm->mem[p] == 't' || vm->mem[p] == 'j') { if (vm->mem[p] == 'l') { lng = 1; if (vm->mem[p + 1] == 'l') p++; } if (vm->mem[p] == 'z' || vm->mem[p] == 'j') lng = 1; p++; }
        char conv = vm->mem[p] ? (char)vm->mem[p++] : 0; int64_t v = 0; if (argi < argc) v = args[argi++]; else { vm_runtime_error(vm, "运行时错误：printf 参数不足"); return -1; }
        char outbuf[1024]; int n = 0;
        if (conv == 'd' || conv == 'i') { spec[si++] = 'l'; spec[si++] = 'l'; spec[si++] = 'd'; spec[si] = 0; n = snprintf(outbuf, sizeof(outbuf), spec, lng ? (long long)v : (long long)(int)v); }
        else if (conv == 'u' || conv == 'o' || conv == 'x' || conv == 'X') { spec[si++] = 'l'; spec[si++] = 'l'; spec[si++] = conv; spec[si] = 0; unsigned long long uv = lng ? (unsigned long long)v : (unsigned long long)(unsigned int)v; n = snprintf(outbuf, sizeof(outbuf), spec, uv); }
        else if (conv == 'c') { spec[si++] = 'c'; spec[si] = 0; n = snprintf(outbuf, sizeof(outbuf), spec, (int)v); }
        else if (conv == 's') { spec[si++] = 's'; spec[si] = 0; if (v == 0) { const char *ns = "(null)"; n = (int)strlen(ns); memcpy(outbuf, ns, (size_t)n + 1); } else { int len = cstr_len(vm, v, 1 << 20); if (len < 0) return -1; char *tmp = xmalloc((size_t)len + 1); memcpy(tmp, vm->mem + v, (size_t)len); tmp[len] = 0; n = snprintf(outbuf, sizeof(outbuf), spec, tmp); if (n >= (int)sizeof(outbuf)) { char *big = xmalloc((size_t)n + 1); snprintf(big, (size_t)n + 1, spec, tmp); buf_putn(out, big, (size_t)n); total += n; free(big); free(tmp); continue; } free(tmp); } }
        else if (conv == 'p') { spec[si++] = 'p'; spec[si] = 0; n = snprintf(outbuf, sizeof(outbuf), spec, (void *)(uintptr_t)v); }
        else if (conv == 'f' || conv == 'F' || conv == 'e' || conv == 'E' || conv == 'g' || conv == 'G' || conv == 'a' || conv == 'A') {
            spec[si++] = conv; spec[si] = 0; double dv = 0; uint64_t dbits = (uint64_t)v; memcpy(&dv, &dbits, 8);
            n = snprintf(outbuf, sizeof(outbuf), spec, dv);
        }
        else { buf_putc(out, '%'); buf_putc(out, conv ? conv : '?'); total += 2; continue; }
        if (n < 0) n = 0;
        if (n >= (int)sizeof(outbuf)) n = (int)sizeof(outbuf) - 1;
        buf_putn(out, outbuf, (size_t)n); total += n;
    }
    return total;
}

/* ---------------- stdin / scanf ---------------- */
static int in_peek(VM *vm) {
    if (!vm->input.data || vm->input_pos < 0 || vm->input_pos >= (int)vm->input.len) return -1;
    return (unsigned char)vm->input.data[vm->input_pos];
}
static int in_get(VM *vm) { int c = in_peek(vm); if (c >= 0) vm->input_pos++; return c; }
static void in_skip_ws(VM *vm) { int c; while ((c = in_peek(vm)) >= 0 && isspace(c)) vm->input_pos++; }
static uint64_t in_read_digits(VM *vm, int base, int width, int *pn) {
    uint64_t val = 0; int n = 0;
    while (n < width) {
        int c = in_peek(vm), d = -1;
        if (c >= '0' && c <= '9') d = c - '0';
        else if (c >= 'a' && c <= 'f') d = c - 'a' + 10;
        else if (c >= 'A' && c <= 'F') d = c - 'A' + 10;
        if (d < 0 || d >= base) break;
        val = val * (uint64_t)base + (uint64_t)d; vm->input_pos++; n++;
    }
    *pn = n; return val;
}
/* scanf writes through pointers bypass OP_STORE, so explicitly mark local variables / arrays whose
 * storage overlaps the written range as initialized (otherwise the variable pool says 未初始化). */
static void vm_mark_written(VM *vm, int64_t addr, size_t n) {
    if (!vm || n == 0 || addr < 0) return;
    uint64_t ws = (uint64_t)addr, we = ws + n;
    for (int fi = 0; fi < vm->nframes; fi++) {
        Frame *fr = &vm->frames[fi];
        for (int j = 0; j < fr->fn->nvars; j++) {
            Var *v = fr->fn->vars[j];
            if (v->storage != 0 && v->storage != 1) continue;
            size_t sz = v->type ? (size_t)v->type->size : 0; if (!sz) continue;
            uint64_t s = (uint64_t)fr->base + (size_t)v->offset;
            if (ws < s + sz && we > s && fr->init_flags) fr->init_flags[v->id] = 1;
        }
    }
}
/* Returns the number of assigned items, 0 on matching failure, EOF (-1) if input ends before first conversion. */
static int vm_scanf_format(VM *vm, int64_t fmtaddr, int64_t *args, int argc) {
    if (!mem_ok(vm, fmtaddr, 1)) { vm_runtime_error(vm, "运行时错误：scanf 格式串地址非法 0x%llx", (unsigned long long)fmtaddr); return -1; }
    int argi = 1, assigned = 0; int64_t fp = fmtaddr;
    while (vm->mem[fp]) {
        unsigned char c = (unsigned char)vm->mem[fp];
        if (isspace(c)) { while (vm->mem[fp] && isspace((unsigned char)vm->mem[fp])) fp++; in_skip_ws(vm); continue; }
        if (c != '%') { fp++; int got = in_get(vm); if (got < 0) return assigned > 0 ? assigned : EOF; if (got != (int)c) return assigned; continue; }
        fp++;
        if (vm->mem[fp] == '%') { fp++; int got = in_get(vm); if (got < 0) return assigned > 0 ? assigned : EOF; if (got != '%') return assigned; continue; }
        int suppress = 0; if (vm->mem[fp] == '*') { suppress = 1; fp++; }
        int width = 0; while (vm->mem[fp] >= '0' && vm->mem[fp] <= '9') { if (width < 1000000) width = width * 10 + (vm->mem[fp] - '0'); fp++; }
        int lmod = 0;
        if (vm->mem[fp] == 'h') { fp++; if (vm->mem[fp] == 'h') { lmod = 1; fp++; } else lmod = 2; }
        else if (vm->mem[fp] == 'l') { fp++; if (vm->mem[fp] == 'l') fp++; lmod = 8; }
        else if (vm->mem[fp] == 'z' || vm->mem[fp] == 't' || vm->mem[fp] == 'j') { fp++; lmod = 8; }
        unsigned char conv = vm->mem[fp] ? (unsigned char)vm->mem[fp++] : 0;
        if (conv == 'c') {
            int w = width > 0 ? width : 1; int64_t ptr = 0;
            if (!suppress) { if (argi >= argc) { vm_runtime_error(vm, "运行时错误：scanf 参数不足（%%c 需要一个字符指针）"); return -1; } ptr = args[argi++]; if (!mem_ok(vm, ptr, (size_t)w)) { vm_runtime_error(vm, "运行时错误：scanf 写入非法地址 0x%llx（%%c 需要可写指针）", (unsigned long long)ptr); return -1; } }
            int k = 0; for (; k < w; k++) { int got = in_get(vm); if (got < 0) break; if (!suppress) vm->mem[ptr + k] = (char)got; }
            if (k == 0) return assigned > 0 ? assigned : EOF;
            if (!suppress) vm_mark_written(vm, ptr, (size_t)k);
            if (!suppress) assigned++; continue;
        }
        if (conv == 's') {
            in_skip_ws(vm); if (in_peek(vm) < 0) return assigned > 0 ? assigned : EOF;
            int64_t ptr = 0; int cap = width > 0 ? width : 0x3fffffff, k = 0;
            if (!suppress) { if (argi >= argc) { vm_runtime_error(vm, "运行时错误：scanf 参数不足（%%s 需要一个字符数组指针）"); return -1; } ptr = args[argi++]; }
            while (k < cap) { int got = in_peek(vm); if (got < 0 || isspace(got)) break; if (!suppress) { if (!mem_ok(vm, ptr + k, 1)) { vm_runtime_error(vm, "运行时错误：scanf 写入非法地址 0x%llx", (unsigned long long)(ptr + k)); return -1; } vm->mem[ptr + k] = (char)got; } k++; vm->input_pos++; }
            if (!suppress) { if (!mem_ok(vm, ptr + k, 1)) { vm_runtime_error(vm, "运行时错误：scanf 写入非法地址 0x%llx", (unsigned long long)(ptr + k)); return -1; } vm->mem[ptr + k] = 0; vm_mark_written(vm, ptr, (size_t)k + 1); assigned++; } continue;
        }
        if (conv == 'f' || conv == 'F' || conv == 'e' || conv == 'E' || conv == 'g' || conv == 'G' || conv == 'a' || conv == 'A') {
            in_skip_ws(vm); if (in_peek(vm) < 0) return assigned > 0 ? assigned : EOF;
            int start = vm->input_pos; int maxw = width > 0 ? width : 0x3fffffff; int rem = (int)vm->input.len - vm->input_pos; if (maxw > rem) maxw = rem; if (maxw <= 0) return assigned;
            char *tmp = xmalloc((size_t)maxw + 1); memcpy(tmp, vm->input.data + start, (size_t)maxw); tmp[maxw] = 0; char *endp = NULL; errno = 0; double dv = strtod(tmp, &endp); int consumed = endp ? (int)(endp - tmp) : 0; free(tmp);
            if (consumed <= 0 || errno == ERANGE) { return assigned; }
            vm->input_pos += consumed;
            if (suppress) continue;
            if (argi >= argc) { vm_runtime_error(vm, "运行时错误：scanf 参数不足（浮点转换需要 &变量 地址）"); return -1; }
            int64_t ptr = args[argi++]; int bytes = lmod == 8 ? 8 : 4;
            if (!mem_ok(vm, ptr, (size_t)bytes)) { vm_runtime_error(vm, "运行时错误：scanf 写入非法地址 0x%llx（浮点转换需要 &变量）", (unsigned long long)ptr); return -1; }
            if (bytes == 8) { uint64_t u = 0; memcpy(&u, &dv, 8); memcpy(vm->mem + ptr, &u, 8); }
            else { float fv = (float)dv; uint32_t u = 0; memcpy(&u, &fv, 4); memcpy(vm->mem + ptr, &u, 4); }
            vm_mark_written(vm, ptr, (size_t)bytes); assigned++; continue;
        }
        if (conv == 'd' || conv == 'i' || conv == 'u' || conv == 'o' || conv == 'x' || conv == 'X') {
            in_skip_ws(vm); if (in_peek(vm) < 0) return assigned > 0 ? assigned : EOF;
            int64_t start = vm->input_pos; int sign = 1, consumed = 0, maxw = width > 0 ? width : 0x3fffffff;
            int got = in_peek(vm); if ((got == '+' || got == '-') && consumed < maxw) { if (got == '-') sign = -1; vm->input_pos++; consumed++; }
            int base = 10; if (conv == 'o') base = 8; else if (conv == 'x' || conv == 'X') base = 16; else if (conv == 'i') base = 0;
            if (base == 0) {
                base = 10; int c0 = in_peek(vm);
                if (c0 == '0') { int c1 = (vm->input_pos + 1 < (int)vm->input.len) ? (unsigned char)vm->input.data[vm->input_pos + 1] : -1; int c2 = (vm->input_pos + 2 < (int)vm->input.len) ? (unsigned char)vm->input.data[vm->input_pos + 2] : -1; base = ((c1 == 'x' || c1 == 'X') && c2 >= 0 && isxdigit(c2)) ? 16 : 8; }
            }
            if (base == 16 && in_peek(vm) == '0' && consumed + 1 < maxw) {
                int c1 = (vm->input_pos + 1 < (int)vm->input.len) ? (unsigned char)vm->input.data[vm->input_pos + 1] : -1;
                int c2 = (vm->input_pos + 2 < (int)vm->input.len) ? (unsigned char)vm->input.data[vm->input_pos + 2] : -1;
                if ((c1 == 'x' || c1 == 'X') && c2 >= 0 && isxdigit(c2)) { vm->input_pos += 2; consumed += 2; }
            }
            int nd = 0; uint64_t val = in_read_digits(vm, base, maxw - consumed, &nd);
            if (nd == 0) { vm->input_pos = start; return assigned; }
            if (suppress) continue;
            if (argi >= argc) { vm_runtime_error(vm, "运行时错误：scanf 参数不足（整数转换需要地址，如 &x）"); return -1; }
            int64_t ptr = args[argi++];
            int bytes = lmod == 1 ? 1 : lmod == 2 ? 2 : lmod == 8 ? 8 : 4;
            uint64_t bits = (uint64_t)(sign < 0 ? -(int64_t)val : (int64_t)val);
            if (!mem_ok(vm, ptr, (size_t)bytes)) { vm_runtime_error(vm, "运行时错误：scanf 写入非法地址 0x%llx（整数转换需要 &变量 作为参数）", (unsigned long long)ptr); return -1; }
            memcpy(vm->mem + ptr, &bits, (size_t)bytes);
            vm_mark_written(vm, ptr, (size_t)bytes);
            assigned++; continue;
        }
        vm_runtime_error(vm, "运行时错误：scanf 暂不支持格式 %%%c（支持 %%d %%i %%u %%o %%x %%f %%lf %%e %%g %%c %%s）", conv ? conv : '?');
        return -1;
    }
    return assigned;
}

void builtin_call(VM *vm, int id, int argc) {
    if (vm->sp < argc) { vm_runtime_error(vm, "运行时错误：内建函数参数栈错误"); return; }
    int64_t *a = &vm->stack[vm->sp - argc];
    int64_t ret = 0; Buf tmp; int used_tmp = 0;
    switch (id) {
        case 0: if (argc < 1) { vm_runtime_error(vm, "运行时错误：printf 缺少格式串"); return; } buf_init(&tmp); used_tmp = 1; { int n = format_into(vm, &tmp, a[0], a, argc, 1); if (n >= 0) { out_putn(vm, tmp.data ? tmp.data : "", tmp.len); ret = n; } } break;
        case 1: { int len = cstr_len(vm, a[0], 1 << 22); if (len >= 0) { out_putn(vm, (char *)vm->mem + a[0], (size_t)len); out_putc(vm, '\n'); ret = len + 1; } } break;
        case 2: out_putc(vm, (char)(unsigned char)a[0]); ret = (unsigned char)a[0]; break;
        case 3: buf_init(&tmp); used_tmp = 1; { int n = format_into(vm, &tmp, a[1], a, argc, 2); if (n >= 0) { vm_write_bytes(vm, a[0], tmp.data ? tmp.data : "", tmp.len + 1); ret = n; } } break;
        case 4: buf_init(&tmp); used_tmp = 1; { int n = format_into(vm, &tmp, a[2], a, argc, 3); if (n >= 0) { size_t lim = (uint64_t)a[1]; if (lim > 0) { size_t cp = tmp.len < lim - 1 ? tmp.len : lim - 1; vm_write_bytes(vm, a[0], tmp.data ? tmp.data : "", cp); char z = 0; vm_write_bytes(vm, a[0] + (int64_t)cp, &z, 1); } ret = n; } } break;
        case 5: ret = heap_alloc(vm, (uint64_t)a[0]); break;
        case 6: { uint64_t total = (uint64_t)a[0] * (uint64_t)a[1]; ret = heap_alloc(vm, total); if (ret) memset(vm->mem + ret, 0, total); break; }
        case 7: if (a[0] == 0) ret = heap_alloc(vm, (uint64_t)a[1]); else { uint64_t oldsz = 0; if (mem_ok(vm, a[0] - 16, 8)) memcpy(&oldsz, vm->mem + a[0] - 16, 8); ret = heap_alloc(vm, (uint64_t)a[1]); if (ret) { uint64_t cp = oldsz < (uint64_t)a[1] ? oldsz : (uint64_t)a[1]; if (mem_ok(vm, a[0], cp)) memcpy(vm->mem + ret, vm->mem + a[0], cp); } } break;
        case 8: ret = 0; break;
        case 9: { int x = (int)a[0]; ret = x < 0 ? -(int64_t)x : (int64_t)x; if (x == (-2147483647 - 1)) ret = -2147483648LL; break; }
        case 10: vm->rng = vm->rng * 1103515245ULL + 12345ULL; ret = (int)((vm->rng >> 16) & 0x7fff); break;
        case 11: vm->rng = (uint64_t)(uint32_t)a[0]; break;
        case 12: vm->done = 1; ret = 0; break;
        case 13: { int64_t p = a[0]; if (mem_ok(vm, p, 1)) { while (vm->mem[p] == ' ' || vm->mem[p] == '\t' || vm->mem[p] == '\n') p++; int sign = 1; if (vm->mem[p] == '-') { sign = -1; p++; } else if (vm->mem[p] == '+') p++; long long v = 0; while (p < (int64_t)vm->mem_size && isdigit((unsigned char)vm->mem[p])) { v = v * 10 + (vm->mem[p++] - '0'); } ret = (int)(sign * v); } } break;
        case 14: { int n = cstr_len(vm, a[0], 1 << 26); ret = n < 0 ? 0 : n; break; }
        case 15: { int64_t p = a[0], q = a[1]; int r = 0; for (int k = 0; k < (1 << 24) && mem_ok(vm, p, 1) && mem_ok(vm, q, 1); k++) { unsigned char x = vm->mem[p++], y = vm->mem[q++]; if (x != y) { r = (int)x - (int)y; break; } if (!x) break; } ret = r; break; }
        case 16: { int64_t p = a[0], q = a[1]; int r = 0; for (uint64_t k = 0; k < (uint64_t)a[2]; k++) { if (!mem_ok(vm, p, 1) || !mem_ok(vm, q, 1)) break; unsigned char x = vm->mem[p++], y = vm->mem[q++]; if (x != y) { r = (int)x - (int)y; break; } if (!x) break; } ret = r; break; }
        case 17: { int64_t d = a[0]; int len = cstr_len(vm, a[1], 1 << 26); if (len >= 0) { vm_write_bytes(vm, d, vm->mem + a[1], (size_t)len + 1); ret = d; } } break;
        case 18: { int64_t d = a[0]; size_t n = (size_t)a[2]; int len = cstr_len(vm, a[1], 1 << 26); if (len >= 0) { size_t cp = (size_t)len < n ? (size_t)len : n; vm_write_bytes(vm, d, vm->mem + a[1], cp); if (cp < n) { memset(vm->mem + d + (int64_t)cp, 0, n - cp); } ret = d; } } break;
        case 19: { int64_t d = a[0]; int dl = cstr_len(vm, d, 1 << 26), sl = cstr_len(vm, a[1], 1 << 26); if (dl >= 0 && sl >= 0) { vm_write_bytes(vm, d + dl, vm->mem + a[1], (size_t)sl + 1); ret = d; } } break;
        case 20: { int64_t s = a[0]; int c = (unsigned char)a[1]; ret = 0; if (mem_ok(vm, s, 1)) { for (int64_t p = s; p < (int64_t)vm->mem_size; p++) { if ((unsigned char)vm->mem[p] == c) { ret = p; break; } if (vm->mem[p] == 0) break; } } } break;
        case 21: if (mem_ok(vm, a[0], (size_t)a[2])) memset(vm->mem + a[0], (int)(unsigned char)a[1], (size_t)a[2]); else vm_runtime_error(vm, "运行时错误：memset 非法地址"); ret = a[0]; break;
        case 22: if (mem_ok(vm, a[0], (size_t)a[2]) && mem_ok(vm, a[1], (size_t)a[2])) memmove(vm->mem + a[0], vm->mem + a[1], (size_t)a[2]); else vm_runtime_error(vm, "运行时错误：memcpy 非法地址"); ret = a[0]; break;
        case 23: ret = isdigit((unsigned char)a[0]) ? 1 : 0; break;
        case 24: ret = isalpha((unsigned char)a[0]) ? 1 : 0; break;
        case 25: ret = isspace((unsigned char)a[0]) ? 1 : 0; break;
        case 26: ret = toupper((unsigned char)a[0]); break;
        case 27: ret = tolower((unsigned char)a[0]); break;
        case 28: if (argc < 1) { vm_runtime_error(vm, "运行时错误：scanf 缺少格式串"); return; } ret = vm_scanf_format(vm, a[0], a, argc); break;
        case 29: ret = in_get(vm); break; /* getchar: read one unsigned byte from the live input buffer, EOF = -1 */
        case 30: { double x = fp_bits_to_double(type_float_basic(1), a[0]); ret = double_to_fp_bits(type_float_basic(1), sqrt(x)); break; }
        case 31: { double x = fp_bits_to_double(type_float_basic(1), a[0]); ret = double_to_fp_bits(type_float_basic(1), fabs(x)); break; }
        case 32: { double x = fp_bits_to_double(type_float_basic(1), a[0]), y = fp_bits_to_double(type_float_basic(1), a[1]); ret = double_to_fp_bits(type_float_basic(1), pow(x, y)); break; }
        case 33: { double x = fp_bits_to_double(type_float_basic(1), a[0]); ret = double_to_fp_bits(type_float_basic(1), floor(x)); break; }
        case 34: { double x = fp_bits_to_double(type_float_basic(1), a[0]); ret = double_to_fp_bits(type_float_basic(1), ceil(x)); break; }
        default: vm_runtime_error(vm, "运行时错误：未知内建函数 id=%d", id); break;
    }
    if (used_tmp) buf_free(&tmp);
    vm->sp -= argc;
    pushv(vm, ret);
}

static uint64_t trunc_u(Type *t, uint64_t v) { if (!t) return v; if (t->kind == TY_PTR) return v; if (t->kind == TY_INT && t->bits > 0 && t->bits < 64) return v & ((1ULL << t->bits) - 1); return v; }
static int64_t signed_of(Type *t, int64_t v) { if (t && t->kind == TY_INT && t->bits == 32) return (int32_t)v; if (t && t->kind == TY_INT && t->bits == 16) return (int16_t)v; if (t && t->kind == TY_INT && t->bits == 8) return (int8_t)v; return v; }

static void exec_bin(VM *vm, Instr *in) {
    int op = in->a; Type *t = in->ty; int64_t b = popv(vm), a = popv(vm); if (vm->has_error) return;
    if (t && t->kind == TY_FLOAT) {
        double da = fp_bits_to_double(t, a), db = fp_bits_to_double(t, b), dr = 0;
        if (op >= BIN_EQ) {
            int c = 0;
            if (op == BIN_EQ) c = (da == db); else if (op == BIN_NE) c = (da != db);
            else if (op == BIN_LT) c = (da < db); else if (op == BIN_LE) c = (da <= db); else if (op == BIN_GT) c = (da > db); else if (op == BIN_GE) c = (da >= db);
            pushv(vm, c); return;
        }
        switch (op) {
            case BIN_ADD: dr = da + db; break; case BIN_SUB: dr = da - db; break; case BIN_MUL: dr = da * db; break;
            case BIN_DIV: if (db == 0.0) { vm_runtime_error(vm, "运行时错误：浮点数除以零"); return; } dr = da / db; break;
            default: vm_runtime_error(vm, "运行时错误：不支持的浮点运算"); return;
        }
        pushv(vm, double_to_fp_bits(t, dr)); return;
    }
    int isptr = !t || t->kind == TY_PTR; int uns = isptr || t->is_unsigned;
    uint64_t ua = trunc_u(t, (uint64_t)a), ub = trunc_u(t, (uint64_t)b); int64_t sa = signed_of(t, a), sb = signed_of(t, b); int64_t r = 0;
    if (op >= BIN_EQ) {
        int c = 0; if (op == BIN_EQ) c = (a == b); else if (op == BIN_NE) c = (a != b); else if (uns) { switch (op) { case BIN_LT: c = ua < ub; break; case BIN_LE: c = ua <= ub; break; case BIN_GT: c = ua > ub; break; case BIN_GE: c = ua >= ub; break; } } else { switch (op) { case BIN_LT: c = sa < sb; break; case BIN_LE: c = sa <= sb; break; case BIN_GT: c = sa > sb; break; case BIN_GE: c = sa >= sb; break; } }
        pushv(vm, c); return;
    }
    switch (op) {
        case BIN_ADD: r = (int64_t)((uint64_t)signed_of(t, a) + (uint64_t)signed_of(t, b)); break;
        case BIN_SUB: r = (int64_t)((uint64_t)signed_of(t, a) - (uint64_t)signed_of(t, b)); break;
        case BIN_MUL: r = (int64_t)((uint64_t)signed_of(t, a) * (uint64_t)signed_of(t, b)); break;
        case BIN_DIV: case BIN_MOD:
            if (b == 0) { vm_runtime_error(vm, "运行时错误：整数除以零"); return; }
            if (uns) { r = op == BIN_DIV ? (int64_t)(ua / ub) : (int64_t)(ua % ub); }
            else { if (sa == INT64_MIN && sb == -1) r = op == BIN_DIV ? INT64_MIN : 0; else r = op == BIN_DIV ? sa / sb : sa % sb; }
            break;
        case BIN_AND: r = (int64_t)(trunc_u(t, (uint64_t)a) & trunc_u(t, (uint64_t)b)); break;
        case BIN_OR: r = (int64_t)(trunc_u(t, (uint64_t)a) | trunc_u(t, (uint64_t)b)); break;
        case BIN_XOR: r = (int64_t)(trunc_u(t, (uint64_t)a) ^ trunc_u(t, (uint64_t)b)); break;
        case BIN_SHL: { int bits = (t && t->kind == TY_INT) ? t->bits : 64; if (bits <= 0) bits = 32; int cnt = (int)((uint64_t)b & (uint64_t)(bits - 1)); r = (int64_t)((uint64_t)signed_of(t, a) << cnt); break; }
        case BIN_SHR: { int bits = (t && t->kind == TY_INT) ? t->bits : 64; if (bits <= 0) bits = 32; int cnt = (int)((uint64_t)b & (uint64_t)(bits - 1)); if (t && t->kind == TY_INT && t->is_unsigned) r = (int64_t)(trunc_u(t, (uint64_t)a) >> cnt); else r = signed_of(t, a) >> cnt; break; }
    }
    pushv(vm, t ? norm_to(t, r) : r);
}

static void exec_instr(VM *vm, Instr *in, int *edge) {
    *edge = in->edge; Frame *f = &vm->frames[vm->nframes - 1];
    switch (in->op) {
        case OP_NOP: case OP_INIT_ZERO: break;
        case OP_PUSH: pushv(vm, in->imm); break;
        case OP_PUSH_LOCAL: pushv(vm, (int64_t)(f->base + (size_t)in->imm)); break;
        case OP_PUSH_GLOBAL: pushv(vm, in->imm); break;
        case OP_LOAD: { int64_t addr = popv(vm); if (vm->has_error) return; pushv(vm, read_scalar(vm, addr, in->ty)); break; }
        case OP_STORE: { int64_t v = popv(vm), addr = popv(vm); if (vm->has_error) return; write_scalar(vm, addr, in->ty, v); if (!vm->has_error) pushv(vm, norm_to(in->ty, v)); break; }
        case OP_DUP: { if (vm->sp <= 0) { vm_runtime_error(vm, "操作数栈下溢"); return; } pushv(vm, vm->stack[vm->sp - 1]); break; }
        case OP_POP: (void)popv(vm); break;
        case OP_JMP: f->pc = (int)in->imm; break;
        case OP_JZ: { int64_t v = popv(vm); if (vm->has_error) return; if (v == 0) { f->pc = (int)in->imm; *edge = in->edge_zero; } else { *edge = in->edge_nonzero; } break; }
        case OP_JNZ: { int64_t v = popv(vm); if (vm->has_error) return; if (v != 0) { f->pc = (int)in->imm; *edge = in->edge_zero ? in->edge_zero : in->edge_nonzero; } else *edge = in->edge_nonzero; break; }
        case OP_BIN: exec_bin(vm, in); break;
        case OP_UN: {
            int64_t a = popv(vm); if (vm->has_error) return; int64_t r = 0;
            if ((in->src_ty && in->src_ty->kind == TY_FLOAT) || (in->ty && in->ty->kind == TY_FLOAT)) {
                double d = in->src_ty && in->src_ty->kind == TY_FLOAT ? fp_bits_to_double(in->src_ty, a) : (double)a;
                if (in->a == UOP_MINUS) r = double_to_fp_bits(in->ty, -d);
                else if (in->a == UOP_NOT) r = (d == 0.0);
                else r = (int64_t)d;
            } else { if (in->a == UOP_MINUS) r = -a; else if (in->a == UOP_BNOT) r = ~a; else if (in->a == UOP_NOT) r = !a; r = in->ty ? norm_to(in->ty, r) : r; }
            pushv(vm, r); break;
        }
        case OP_CAST: { int64_t a = popv(vm); if (vm->has_error) return; Type *src = in->src_ty ? in->src_ty : type_basic(3, 0); pushv(vm, (in->ty && in->ty->kind == TY_FLOAT) || (src && src->kind == TY_FLOAT) ? fp_cast(a, src, in->ty) : (in->ty ? norm_to(in->ty, a) : a)); break; }
        case OP_CALL: {
            int argc = in->b; Func *callee = vm->prog->funcs[in->a];
            if (argc > 64) { vm_runtime_error(vm, "运行时错误：调用参数过多"); return; }
            int64_t argv[64]; for (int i = 0; i < argc; i++) argv[i] = vm->stack[vm->sp - argc + i]; vm->sp -= argc;
            size_t caller_base = f->base; size_t ret_dst = in->imm >= 0 ? caller_base + (size_t)in->imm : 0;
            if (vm_push_frame(vm, callee, ret_dst) < 0) return;
            Frame *nf = &vm->frames[vm->nframes - 1];
            for (int i = 0; i < argc && i < callee->nparams; i++) {
                Var *pv = callee->params[i]; int64_t dst = (int64_t)(nf->base + (size_t)pv->offset);
                if (pv->type->kind == TY_STRUCT) { if (mem_ok(vm, argv[i], (size_t)pv->type->size)) memmove(vm->mem + dst, vm->mem + argv[i], (size_t)pv->type->size); else { vm_runtime_error(vm, "运行时错误：结构体参数地址非法"); return; } }
                else write_scalar(vm, dst, pv->type, argv[i]);
            }
            break;
        }
        case OP_BUILTIN: builtin_call(vm, in->a, in->b); break;
        case OP_RET: {
            Type *rt = f->fn->ret; int64_t val = 0;
            if (rt->kind != TY_VOID) { val = popv(vm); if (vm->has_error) return; }
            if (rt->kind == TY_STRUCT) { int64_t src = val, dst = (int64_t)f->ret_dst; if (!mem_ok(vm, src, (size_t)rt->size) || !mem_ok(vm, dst, (size_t)rt->size)) { vm_runtime_error(vm, "运行时错误：结构体返回值拷贝地址非法"); return; } memmove(vm->mem + dst, vm->mem + src, (size_t)rt->size); val = dst; }
            else if (rt->kind == TY_INT) val = norm_to(rt, val);
            /* __flowc_init__ is an internal global-initializer helper, not a visible function frame. */
            if (strcmp(f->fn->name, "__flowc_init__") == 0) vm_clear_return_frame(vm);
            else vm_keep_return_frame(vm, f, val);
            vm_pop_frame(vm);
            if (vm->nframes == 0) { if (!vm->init_stage) vm->done = 1; return; }
            pushv(vm, val); break;
        }
        case OP_MEMCPY: { int64_t src = popv(vm), dst = popv(vm); if (vm->has_error) return; size_t n = (size_t)in->imm; if (!mem_ok(vm, dst, n) || !mem_ok(vm, src, n)) { vm_runtime_error(vm, "运行时错误：内存拷贝地址非法"); return; } memmove(vm->mem + dst, vm->mem + src, n); pushv(vm, dst); break; }
        case OP_MEMSET0: { int64_t addr = popv(vm); if (vm->has_error) return; size_t n = (size_t)in->imm; if (!mem_ok(vm, addr, n)) { vm_runtime_error(vm, "运行时错误：内存清零地址非法"); return; } memset(vm->mem + addr, 0, n); pushv(vm, addr); break; }
        case OP_ACTIVATE: if (in->a >= 0 && in->a < f->fn->nvars) f->active[in->a] = 1; break;
        case OP_DEACTIVATE: if (in->a >= 0 && in->a < f->fn->nvars) f->active[in->a] = 0; break;
        case OP_MARK_INIT: if (in->a >= 0 && in->a < f->fn->nvars) f->init_flags[in->a] = 1; break;
        default: vm_runtime_error(vm, "运行时错误：未知指令 %d", in->op); break;
    }
}

/* ---------- history & snapshots ---------- */
static void free_history(VM *vm) { for (int i = 0; i < vm->hist_n; i++) { free(vm->history[i].nodeId); free(vm->history[i].nextNodeId); } free(vm->history); vm->history = NULL; vm->hist_n = vm->hist_cap = 0; }
static int peek_next_gid(VM *vm) {
    if (vm->done || vm->has_error || vm->nframes <= 0) return -1;
    Frame *f = &vm->frames[vm->nframes - 1]; Func *fn = f->fn; int pc = f->pc, guard = 0;
    while (pc >= 0 && pc < fn->ncode && guard++ < fn->ncode * 4 + 16) {
        Instr *in = &fn->code[pc];
        if (in->op == OP_JMP && !in->end) { pc = (int)in->imm; continue; }
        if (in->gid >= 0) return in->gid;
        pc++;
    }
    return -1;
}
static void next_node_string(VM *vm, char *buf, size_t sz) {
    if (vm->has_error || vm->done || vm->nframes <= 0) { buf[0] = 0; return; }
    int g = peek_next_gid(vm); if (g < 0) { buf[0] = 0; return; }
    snprintf(buf, sz, "%s#%d", vm->frames[vm->nframes - 1].fn->name, g);
}
static void record_history(VM *vm, Func *ef, Instr *in, int edge, int depth) {
    if (vm->hist_n >= vm->hist_cap) { vm->hist_cap = vm->hist_cap ? vm->hist_cap * 2 : 128; vm->history = xrealloc(vm->history, sizeof(StepRecord) * (size_t)vm->hist_cap); }
    StepRecord *r = &vm->history[vm->hist_n++]; memset(r, 0, sizeof(*r));
    char nb[128]; snprintf(nb, sizeof(nb), "%s#%d", ef->name, in->gid); r->nodeId = xstrdup(nb); r->edge = (PortCode)edge; r->phase = in->phase; r->funcDepth = depth; r->execFn = ef;
    char nb2[128]; next_node_string(vm, nb2, sizeof(nb2)); r->nextNodeId = nb2[0] ? xstrdup(nb2) : NULL;
}
static void clear_snap_cache(VM *vm);
/* run until one node action completes; returns 1 if completed */
static int vm_do_action(VM *vm) {
    if (vm->done || vm->has_error) return 0;
    if (vm->steps >= (uint64_t)VM_STEP_LIMIT) { vm->cur_fn = vm->nframes > 0 ? vm->frames[vm->nframes - 1].fn : NULL; vm->cur_gid = -1; vm_runtime_error(vm, "疑似死循环：已超过 %d 步上限，已暂停执行", VM_STEP_LIMIT); return 0; }
    while (!vm->done && !vm->has_error) {
        if (vm->nframes <= 0) { vm->done = 1; return 0; }
        Frame *f = &vm->frames[vm->nframes - 1]; Func *ef = f->fn;
        if (f->pc < 0 || f->pc >= ef->ncode) { vm->cur_fn = ef; vm->cur_gid = -1; vm_runtime_error(vm, "运行时错误：程序计数器越界（函数 %s）", ef->name); return 0; }
        Instr *in = &ef->code[f->pc]; vm->cur_fn = ef; vm->cur_gid = in->gid;
        int depth = vm->nframes; int edge = PORT_NONE;
        int pc_before = f->pc; f->pc = pc_before + 1;
        g_cur_op = in->op;
        exec_instr(vm, in, &edge);
        if (vm->has_error) return 0;
        if (in->end) {
            vm->steps++;
            snprintf(vm->last_node, sizeof(vm->last_node), "%s#%d", ef->name, in->gid);
            vm->last_edge = (PortCode)edge; vm->last_phase = in->phase; vm->last_exec_depth = depth; vm->last_exec_fn = ef;
            vm->last_next[0] = 0; next_node_string(vm, vm->last_next, sizeof(vm->last_next));
            record_history(vm, ef, in, edge, depth);
            return 1;
        }
    }
    return 0;
}
static void run_raw_init(VM *vm) {
    while (vm->nframes > 0 && !vm->has_error) {
        Frame *f = &vm->frames[vm->nframes - 1]; Func *ef = f->fn;
        if (f->pc < 0 || f->pc >= ef->ncode) { vm->cur_fn = ef; vm->cur_gid = -1; vm_runtime_error(vm, "运行时错误：初始化代码越界"); return; }
        Instr *in = &ef->code[f->pc]; vm->cur_fn = ef; vm->cur_gid = in->gid;
        int pc_before = f->pc; f->pc = pc_before + 1;
        g_cur_op = in->op;
        int edge; exec_instr(vm, in, &edge);
    }
}
static void reset_for_restart(VM *vm) {
    vm_clear_return_frame(vm);
    for (int i = vm->nframes - 1; i >= 0; i--) { free(vm->frames[i].init_flags); free(vm->frames[i].active); }
    vm->nframes = 0; vm->sp = 0; vm->stack_ptr = vm->mem_size; vm->steps = 0; vm->done = 0; vm->has_error = 0; vm->err[0] = 0; vm->err_node[0] = 0;
    vm->last_node[0] = 0; vm->last_next[0] = 0; vm->last_edge = PORT_NONE; vm->last_phase = NULL; vm->last_exec_depth = 0; vm->last_exec_fn = NULL;
    free_history(vm); clear_snap_cache(vm); buf_clear(&vm->out); vm->input_pos = 0;
}
static int start_main(VM *vm, ErrList *errs) {
    Func *mainf = program_find_func(vm->prog, "main");
    if (!mainf || !mainf->is_definition || !mainf->is_compiled) { vm->cur_fn = NULL; vm->cur_gid = -1; vm_runtime_error(vm, "程序缺少已定义的 main 函数"); if (errs) err_add(errs, 0, NULL, "程序缺少已定义的 main 函数"); return 0; }
    if (vm_push_frame(vm, mainf, 0) < 0) { if (errs) err_add(errs, 0, NULL, "%s", vm->err); return 0; }
    return 1;
}
VM *vm_create(Program *p, ErrList *errs) {
    VM *vm = xcalloc(1, sizeof(VM)); vm->prog = p; vm->mem = xcalloc(1, VM_MEM_SIZE); vm->mem_size = VM_MEM_SIZE;
    vm->rng = 1; buf_init(&vm->out); buf_init(&vm->input);
    for (int i = 0; i < g_nstrs; i++) { int a = g_strs[i].addr; if (a + g_strs[i].len + 1 <= (int)vm->mem_size) memcpy(vm->mem + a, g_strs[i].bytes, (size_t)g_strs[i].len + 1); }
    size_t hs = ALIGN_UP((size_t)g_static_cur, 16); vm->heap_start = vm->heap_cur = hs; vm->heap_limit = VM_MEM_SIZE - 2 * 1024 * 1024; vm->stack_ptr = VM_MEM_SIZE;
    vm->init_stage = 1;
    Func *initfn = p->current; vm->init_fn = initfn;
    if (initfn && initfn->ncode > 0) { if (vm_push_frame(vm, initfn, 0) >= 0) run_raw_init(vm); }
    if (vm->has_error) { if (errs) err_add(errs, 0, NULL, "%s", vm->err); vm->init_stage = 0; return vm; }
    vm->init_stage = 0; for (int i = vm->nframes - 1; i >= 0; i--) { free(vm->frames[i].init_flags); free(vm->frames[i].active); } vm->nframes = 0; vm->sp = 0; vm->stack_ptr = vm->mem_size; vm->done = 0; vm->steps = 0; buf_clear(&vm->out);
    vm->baseline = xmalloc(VM_MEM_SIZE); memcpy(vm->baseline, vm->mem, VM_MEM_SIZE);
    start_main(vm, errs);
    return vm;
}
int vm_set_input(VM *vm, const char *text) {
    if (!vm) return 0;
    /* Runtime start: make a private input buffer copy of stdin. scanf reads this buffer only;
     * input_pos is the consumed cursor, so snapshots can expose the remaining buffer text. */
    buf_clear(&vm->input);
    if (text && *text) { if (!vm->input.data) buf_init(&vm->input); buf_putn(&vm->input, text, strlen(text)); }
    vm->input_pos = 0; return 1;
}
int vm_append_input(VM *vm, const char *text) {
    if (!vm) return 0;
    if (text && *text) { if (!vm->input.data) buf_init(&vm->input); buf_putn(&vm->input, text, strlen(text)); }
    return 1;
}
void vm_destroy(VM *vm) {
    if (!vm) return;
    vm_clear_return_frame(vm);
    for (int i = vm->nframes - 1; i >= 0; i--) { free(vm->frames[i].init_flags); free(vm->frames[i].active); }
    free_history(vm); clear_snap_cache(vm); free(vm->mem); free(vm->baseline); buf_free(&vm->out); buf_free(&vm->input); free(vm);
}
void vm_step(VM *vm) { vm_do_action(vm); }
void vm_run(VM *vm) {
    while (!vm->done && !vm->has_error) { if (!vm_do_action(vm)) break; if (vm->steps >= (uint64_t)VM_STEP_LIMIT) { vm->cur_fn = vm->nframes > 0 ? vm->frames[vm->nframes - 1].fn : NULL; vm->cur_gid = -1; vm_runtime_error(vm, "疑似死循环：已超过 %d 步上限，已暂停执行", VM_STEP_LIMIT); break; } }
}
void vm_step_over(VM *vm) {
    if (vm->done || vm->has_error) return; int startDepth = vm->nframes;
    while (!vm->done && !vm->has_error) { if (!vm_do_action(vm)) break; if (vm->last_exec_depth <= startDepth) break; if (vm->steps >= (uint64_t)VM_STEP_LIMIT) { vm->cur_fn = vm->nframes > 0 ? vm->frames[vm->nframes - 1].fn : NULL; vm->cur_gid = -1; vm_runtime_error(vm, "疑似死循环：已超过 %d 步上限，已暂停执行", VM_STEP_LIMIT); break; } }
}
void vm_step_out(VM *vm) {
    if (vm->done || vm->has_error) return; int startDepth = vm->nframes; int target = startDepth - 1; if (target < 0) target = 0;
    while (!vm->done && !vm->has_error) {
        if (!vm_do_action(vm)) break;
        /* Stop on the return action itself so step-out also shows the one-step returned-frame ghost. */
        if ((vm->has_return_frame && vm->return_step == vm->steps && vm->nframes <= target) || vm->last_exec_depth <= target) break;
        if (vm->steps >= (uint64_t)VM_STEP_LIMIT) { vm->cur_fn = vm->nframes > 0 ? vm->frames[vm->nframes - 1].fn : NULL; vm->cur_gid = -1; vm_runtime_error(vm, "疑似死循环：已超过 %d 步上限，已暂停执行", VM_STEP_LIMIT); break; }
    }
}
void vm_rewind(VM *vm, uint64_t target_steps) {
    if (target_steps > vm->steps) target_steps = vm->steps;
    reset_for_restart(vm);
    memcpy(vm->mem, vm->baseline, vm->mem_size); vm->heap_cur = vm->heap_start; vm->stack_ptr = vm->mem_size;
    vm->done = 0; vm->has_error = 0; vm->nframes = 0; vm->sp = 0; ErrList dummy; err_init(&dummy);
    if (!start_main(vm, &dummy)) { err_free(&dummy); return; } err_free(&dummy);
    while (vm->steps < target_steps && !vm->done && !vm->has_error) { if (!vm_do_action(vm)) break; }
    clear_snap_cache(vm);
}
void vm_reset(VM *vm) { vm_rewind(vm, 0); }

/* ---------- changed[] cache ---------- */
typedef struct { char key[160]; uint64_t hash; } CacheEnt;
typedef struct { CacheEnt *e; int n, cap; } SnapCache;
static void clear_snap_cache(VM *vm) { SnapCache *c = vm->snap_cache; if (!c) return; free(c->e); c->e = NULL; c->n = c->cap = 0; }
static uint64_t fnv_bytes(const void *p, size_t n) { const unsigned char *b = p; uint64_t h = 1469598103934665603ULL; for (size_t i = 0; i < n; i++) { h ^= b[i]; h *= 1099511628211ULL; } return h; }
static int cache_lookup(SnapCache *c, const char *key, uint64_t *old) { if (!c) return 0; for (int i = 0; i < c->n; i++) if (!strcmp(c->e[i].key, key)) { *old = c->e[i].hash; return 1; } return 0; }
static void cache_put(SnapCache *c, const char *key, uint64_t h) { if (c->n >= c->cap) { c->cap = c->cap ? c->cap * 2 : 64; c->e = xrealloc(c->e, sizeof(CacheEnt) * (size_t)c->cap); } snprintf(c->e[c->n].key, 160, "%s", key); c->e[c->n].hash = h; c->n++; }

/* ---------- variable JSON ---------- */
static void typed_value_into(VM *vm, cJSON *obj, Type *t, int64_t addr, int depth, int *vis, int nvis);
static cJSON *new_typed_obj(VM *vm, Type *t, int64_t addr, int depth, int *vis, int nvis) { cJSON *o = cJSON_CreateObject(); typed_value_into(vm, o, t, addr, depth, vis, nvis); return o; }
static void add_num_value(cJSON *o, const char *key, Type *t, int64_t v) { if (t && t->is_unsigned && t->bits == 64 && (uint64_t)v > 9007199254740991ULL) { char *s = xasprintf("%llu", (unsigned long long)v); cJSON_AddStringToObject(o, key, s); free(s); } else cJSON_AddNumberToObject(o, key, (double)v); }
/* Keep valid UTF-8 sequences intact in char-array text previews (e.g. a Chinese name read by
 * scanf("%s", name)); only malformed bytes and non-printable controls become placeholders. */
static int vm_utf8_text_len(const unsigned char *s, size_t n) {
    unsigned char c = s[0];
    if (c >= 0xC2 && c <= 0xDF) return (n >= 2 && (s[1] & 0xC0) == 0x80) ? 2 : 0;
    if (c >= 0xE0 && c <= 0xEF) {
        if (n < 3 || (s[1] & 0xC0) != 0x80 || (s[2] & 0xC0) != 0x80) return 0;
        if (c == 0xE0 && s[1] < 0xA0) return 0;
        if (c == 0xED && s[1] > 0x9F) return 0;
        return 3;
    }
    if (c >= 0xF0 && c <= 0xF4) {
        if (n < 4 || (s[1] & 0xC0) != 0x80 || (s[2] & 0xC0) != 0x80 || (s[3] & 0xC0) != 0x80) return 0;
        if (c == 0xF0 && s[1] < 0x90) return 0;
        if (c == 0xF4 && s[1] > 0x8F) return 0;
        return 4;
    }
    return 0;
}
static void typed_value_into(VM *vm, cJSON *obj, Type *t, int64_t addr, int depth, int *vis, int nvis) {
    char *ts = type_to_str(t); cJSON_AddStringToObject(obj, "type", ts); free(ts);
    if (!t) return;
    if (t->kind == TY_INT) { int64_t v = read_scalar(vm, addr, t); add_num_value(obj, "value", t, v); return; }
    if (t->kind == TY_FLOAT) { int64_t v = read_scalar(vm, addr, t); cJSON_AddNumberToObject(obj, "value", fp_bits_to_double(t, v)); return; }
    if (t->kind == TY_PTR) {
        int64_t v = read_scalar(vm, addr, t); char hex[32]; if (v == 0) snprintf(hex, sizeof(hex), "0x0"); else snprintf(hex, sizeof(hex), "0x%llx", (unsigned long long)v);
        cJSON_AddStringToObject(obj, "value", hex);
        Type *bt = t->base;
        if (v != 0 && depth < 64 && bt && bt->kind != TY_VOID && mem_ok(vm, v, (size_t)bt->size)) {
            int seen = 0; if (bt->kind == TY_STRUCT) { for (int i = 0; i < nvis; i++) if (vis[i] == (int)v) seen = 1; }
            if (!seen && nvis < 8) { int nv[9]; for (int i = 0; i < nvis; i++) nv[i] = vis[i]; nv[nvis] = (int)v; cJSON_AddItemToObject(obj, "deref", new_typed_obj(vm, bt, v, depth + 1, nv, nvis + 1)); }
            else if (seen) cJSON_AddStringToObject(obj, "derefNote", "(递归引用，已停止展开)");
        }
        return;
    }
    if (t->kind == TY_ARRAY) {
        int count = t->len > 64 ? 64 : t->len; cJSON *arr = cJSON_CreateArray();
        for (int i = 0; i < count; i++) {
            int64_t ea = addr + (int64_t)i * t->base->size;
            if (t->base->kind == TY_INT) { int64_t v = read_scalar(vm, ea, t->base); cJSON_AddItemToArray(arr, cJSON_CreateNumber((double)v)); }
            else if (t->base->kind == TY_FLOAT) { int64_t v = read_scalar(vm, ea, t->base); cJSON_AddItemToArray(arr, cJSON_CreateNumber(fp_bits_to_double(t->base, v))); }
            else if (t->base->kind == TY_PTR) { int64_t v = read_scalar(vm, ea, t->base); char hx[32]; snprintf(hx, sizeof(hx), "0x%llx", (unsigned long long)v); cJSON_AddItemToArray(arr, cJSON_CreateString(hx)); }
            else if (depth < 64) { cJSON *eo = cJSON_CreateObject(); typed_value_into(vm, eo, t->base, ea, depth + 1, vis, nvis); cJSON *vv = cJSON_DetachItemFromObjectCaseSensitive(eo, "value"); if (vv) cJSON_AddItemToArray(arr, vv); else cJSON_AddItemToArray(arr, cJSON_CreateNull()); cJSON_Delete(eo); }
        }
        cJSON_AddItemToObject(obj, "value", arr); cJSON_AddNumberToObject(obj, "length", t->len);
        if (t->base->kind == TY_INT && t->base->bits == 8) {
            int n = t->len > 256 ? 256 : t->len; char *txt = xmalloc((size_t)n * 2 + 1); int k = 0;
            for (int i = 0; i < n && addr + i < (int64_t)vm->mem_size; ) {
                unsigned char c = (unsigned char)vm->mem[addr + i]; if (!c) break;
                if (c >= 32 && c < 127) { txt[k++] = (char)c; i++; }
                else if (c >= 128) {
                    int u = vm_utf8_text_len((const unsigned char *)vm->mem + addr + i, (size_t)(n - i));
                    if (u > 0) { memcpy(txt + k, vm->mem + addr + i, (size_t)u); k += u; i += u; }
                    else { txt[k++] = '?'; i++; }
                } else if (c == '\n') { txt[k++] = '\\'; txt[k++] = 'n'; i++; }
                else if (c == '\t') { txt[k++] = '\\'; txt[k++] = 't'; i++; }
                else { txt[k++] = '?'; i++; }
            }
            txt[k] = 0; cJSON_AddStringToObject(obj, "text", txt); free(txt);
        }
        return;
    }
    if (t->kind == TY_STRUCT) {
        cJSON *vo = cJSON_CreateObject(); StructDef *sd = t->sdef;
        if (sd) for (Member *m = sd->members; m && depth < 128; m = m->next) {
            int64_t ma = addr + m->offset; cJSON *mo = new_typed_obj(vm, m->type, ma, depth + 1, vis, nvis); cJSON_AddNumberToObject(mo, "offset", m->offset);
            cJSON_AddItemToObject(vo, m->name, mo);
        }
        cJSON_AddItemToObject(obj, "value", vo); return;
    }
    cJSON_AddNullToObject(obj, "value");
}

static const char *kind_of_type(Type *t) { if (!t) return "scalar"; if (t->kind == TY_ARRAY) return "array"; if (t->kind == TY_PTR) return "ptr"; if (t->kind == TY_STRUCT) return "struct"; return "scalar"; }

static cJSON *snapshot_frame_vars(VM *vm, Frame *f, SnapCache *old, SnapCache *nc, cJSON *changed) {
    cJSON *vars = cJSON_CreateArray();
    for (int j = 0; j < f->fn->nvars; j++) {
        Var *v = f->fn->vars[j]; if (v->storage != 0 && v->storage != 1) continue; if (!f->active[v->id]) continue;
        int init = f->init_flags[v->id] ? 1 : 0; int64_t addr = (int64_t)(f->base + (size_t)v->offset);
        char key[160]; snprintf(key, sizeof(key), "L:%s:%d:%llx", f->fn->name, v->id, (unsigned long long)addr);
        uint64_t hash = init ? fnv_bytes(vm->mem + addr, (size_t)v->type->size) : 0; uint64_t oldhash = 0; int had = cache_lookup(old, key, &oldhash); int ischanged = had && oldhash != hash;
        cache_put(nc, key, hash);
        cJSON *vo = cJSON_CreateObject(); cJSON_AddStringToObject(vo, "name", v->name); cJSON_AddStringToObject(vo, "kind", kind_of_type(v->type));
        char hex[32]; snprintf(hex, sizeof(hex), "0x%llx", (unsigned long long)addr); cJSON_AddStringToObject(vo, "addr", hex);
        cJSON_AddBoolToObject(vo, "changed", ischanged); cJSON_AddBoolToObject(vo, "initialized", init);
        if (init) { int vis[8]; int nv = 0; typed_value_into(vm, vo, v->type, addr, 0, vis, nv); }
        else { char *ts = type_to_str(v->type); cJSON_AddStringToObject(vo, "type", ts); free(ts); cJSON_AddNullToObject(vo, "value"); }
        cJSON_AddItemToArray(vars, vo);
        if (ischanged) { char lbl[160]; snprintf(lbl, sizeof(lbl), "frame:%s:%s", f->fn->name, v->name); cJSON_AddItemToArray(changed, cJSON_CreateString(lbl)); }
    }
    return vars;
}

/* Synthetic read-only variable row: "↩ return" with the concrete returned value. */
static cJSON *snapshot_return_var(VM *vm, Type *rt) {
    cJSON *rv = cJSON_CreateObject();
    cJSON_AddStringToObject(rv, "name", "返回值");
    cJSON_AddBoolToObject(rv, "isReturn", 1);
    cJSON_AddBoolToObject(rv, "initialized", 1);
    cJSON_AddBoolToObject(rv, "changed", 1);
    cJSON_AddStringToObject(rv, "addr", "");
    char *ts = type_to_str(rt); cJSON_AddStringToObject(rv, "type", ts); free(ts);
    if (!rt || rt->kind == TY_VOID) {
        cJSON_AddStringToObject(rv, "kind", "return");
        cJSON_AddStringToObject(rv, "value", "（无返回值）");
    } else if (rt->kind == TY_INT || rt->kind == TY_FLOAT) {
        cJSON_AddStringToObject(rv, "kind", "scalar");
        if (rt->kind == TY_FLOAT) cJSON_AddNumberToObject(rv, "value", fp_bits_to_double(rt, vm->return_value));
        else add_num_value(rv, "value", rt, vm->return_value);
    } else if (rt->kind == TY_PTR) {
        char hex[32]; int64_t v = vm->return_value;
        if (v == 0) snprintf(hex, sizeof(hex), "0x0"); else snprintf(hex, sizeof(hex), "0x%llx", (unsigned long long)v);
        cJSON_AddStringToObject(rv, "kind", "ptr"); cJSON_AddStringToObject(rv, "value", hex);
    } else if (rt->kind == TY_STRUCT) {
        cJSON_AddStringToObject(rv, "kind", "struct");
        int vis[8]; int nv = 0; typed_value_into(vm, rv, rt, vm->return_value, 0, vis, nv);
    } else {
        cJSON_AddStringToObject(rv, "kind", kind_of_type(rt)); cJSON_AddNullToObject(rv, "value");
    }
    return rv;
}

cJSON *vm_snapshot(VM *vm) {
    cJSON *root = cJSON_CreateObject();
    cJSON_AddNumberToObject(root, "step", (double)vm->steps);
    if (vm->last_node[0]) cJSON_AddStringToObject(root, "nodeId", vm->last_node); else cJSON_AddNullToObject(root, "nodeId");
    const char *en = port_name(vm->last_edge); if (en) cJSON_AddStringToObject(root, "edge", en); else cJSON_AddNullToObject(root, "edge");
    if (vm->last_phase) cJSON_AddStringToObject(root, "phase", vm->last_phase); else cJSON_AddNullToObject(root, "phase");
    if (!vm->done && !vm->has_error && vm->last_next[0]) cJSON_AddStringToObject(root, "nextNodeId", vm->last_next); else cJSON_AddNullToObject(root, "nextNodeId");
    cJSON *changed = cJSON_CreateArray();
    if (vm->steps > 0 && vm->last_node[0]) cJSON_AddItemToArray(changed, cJSON_CreateString(vm->last_node));
    SnapCache *old = (SnapCache *)vm->snap_cache; SnapCache *nc = xcalloc(1, sizeof(SnapCache));
    cJSON *stack = cJSON_CreateArray();
    for (int i = 0; i < vm->nframes; i++) {
        Frame *f = &vm->frames[i]; cJSON *fo = cJSON_CreateObject(); cJSON_AddStringToObject(fo, "func", f->fn->name); cJSON_AddBoolToObject(fo, "current", i == vm->nframes - 1); cJSON_AddNumberToObject(fo, "depth", i + 1);
        char basehex[32]; snprintf(basehex, sizeof(basehex), "0x%llx", (unsigned long long)f->base); cJSON_AddStringToObject(fo, "base", basehex);
        cJSON_AddItemToObject(fo, "vars", snapshot_frame_vars(vm, f, old, nc, changed)); cJSON_AddItemToArray(stack, fo);
    }
    /* Ghost frame: shown for exactly the snapshot whose step number is the completed return action. */
    if (vm->has_return_frame && vm->return_step == vm->steps) {
        Frame *rf = &vm->return_frame; cJSON *fo = cJSON_CreateObject();
        cJSON_AddStringToObject(fo, "func", rf->fn->name);
        cJSON_AddBoolToObject(fo, "current", 0);
        cJSON_AddBoolToObject(fo, "returned", 1);
        cJSON_AddBoolToObject(fo, "lingering", 1);
        cJSON_AddNumberToObject(fo, "depth", vm->nframes + 1);
        char basehex[32]; snprintf(basehex, sizeof(basehex), "0x%llx", (unsigned long long)rf->base); cJSON_AddStringToObject(fo, "base", basehex);
        cJSON *rv = snapshot_return_var(vm, rf->fn->ret);
        cJSON_AddItemToObject(fo, "returnValue", cJSON_Duplicate(rv, 1));
        cJSON *rvars = snapshot_frame_vars(vm, rf, old, nc, changed);
        cJSON_AddItemToArray(rvars, rv);
        cJSON_AddItemToObject(fo, "vars", rvars);
        cJSON_AddItemToArray(stack, fo);
    }
    cJSON_AddItemToObject(root, "stack", stack);
    cJSON *globals = cJSON_CreateArray();
    for (int gi = 0; gi < vm->prog->nglobals; gi++) {
        Var *v = vm->prog->globals[gi]; if (v->storage != 2 && v->storage != 3) continue;
        int64_t addr = v->offset; char key[160]; snprintf(key, sizeof(key), "G:%d:%llx", v->id, (unsigned long long)addr);
        uint64_t hash = fnv_bytes(vm->mem + addr, (size_t)v->type->size); uint64_t oldhash = 0; int had = cache_lookup(old, key, &oldhash); int ischanged = had && oldhash != hash;
        cache_put(nc, key, hash);
        cJSON *vo = cJSON_CreateObject(); cJSON_AddStringToObject(vo, "name", v->name); cJSON_AddStringToObject(vo, "kind", kind_of_type(v->type));
        char hex[32]; snprintf(hex, sizeof(hex), "0x%llx", (unsigned long long)addr); cJSON_AddStringToObject(vo, "addr", hex);
        cJSON_AddBoolToObject(vo, "changed", ischanged); cJSON_AddBoolToObject(vo, "initialized", 1);
        if (v->storage == 3) { cJSON_AddBoolToObject(vo, "isStaticLocal", 1); if (v->owner) cJSON_AddStringToObject(vo, "owner", v->owner->name); }
        int vis[8]; int nv = 0; typed_value_into(vm, vo, v->type, addr, 0, vis, nv);
        cJSON_AddItemToArray(globals, vo);
        if (ischanged) { char lbl[160]; snprintf(lbl, sizeof(lbl), "globals:%s", v->name); cJSON_AddItemToArray(changed, cJSON_CreateString(lbl)); }
    }
    cJSON_AddItemToObject(root, "globals", globals);
    cJSON_AddStringToObject(root, "output", vm->out.data ? vm->out.data : "");
    cJSON_AddStringToObject(root, "stdin", vm->input.data ? vm->input.data : "");
    cJSON_AddNumberToObject(root, "stdinPos", (double)vm->input_pos);
    cJSON_AddNumberToObject(root, "stdinLen", (double)vm->input.len);
    /* stdin is copied into vm->input at session start; scanf consumes that buffer by advancing input_pos.
     * Publish the remaining suffix as the live input buffer (auto-refreshed by every snapshot). */
    int buf_pos = vm->input_pos < 0 ? 0 : (vm->input_pos > vm->input.len ? vm->input.len : vm->input_pos);
    int buf_rem = vm->input.len - buf_pos;
    char *buf_txt = xmalloc((size_t)buf_rem + 1);
    if (buf_rem > 0 && vm->input.data) memcpy(buf_txt, vm->input.data + buf_pos, (size_t)buf_rem);
    buf_txt[buf_rem] = 0;
    cJSON_AddStringToObject(root, "buffer", buf_txt);
    cJSON_AddNumberToObject(root, "bufferLen", buf_rem);
    cJSON_AddNumberToObject(root, "bufferRead", buf_pos);
    free(buf_txt);
    cJSON_AddItemToObject(root, "changed", changed);
    cJSON_AddBoolToObject(root, "done", vm->done ? 1 : 0);
    if (vm->has_error) { cJSON *eo = cJSON_CreateObject(); cJSON_AddStringToObject(eo, "msg", vm->err); if (vm->err_node[0]) cJSON_AddStringToObject(eo, "nodeId", vm->err_node); else cJSON_AddNullToObject(eo, "nodeId"); cJSON_AddItemToObject(root, "error", eo); }
    else cJSON_AddNullToObject(root, "error");
    cJSON *taken = cJSON_CreateArray(); char **seen = NULL; int nseen = 0, capseen = 0;
    for (int hi = 0; hi < vm->hist_n; hi++) {
        StepRecord *r = &vm->history[hi]; if (r->edge == PORT_NONE || !r->nextNodeId) continue;
        char key[384]; snprintf(key, sizeof(key), "%s|%s|%s", r->nodeId, port_name(r->edge), r->nextNodeId);
        int dup = 0; for (int k = 0; k < nseen; k++) if (!strcmp(seen[k], key)) { dup = 1; break; } if (dup) continue;
        if (nseen >= capseen) { capseen = capseen ? capseen * 2 : 32; seen = xrealloc(seen, sizeof(char *) * (size_t)capseen); } seen[nseen++] = xstrdup(key);
        cJSON *eo = cJSON_CreateObject(); cJSON_AddStringToObject(eo, "from", r->nodeId); cJSON_AddStringToObject(eo, "fromPort", port_name(r->edge)); cJSON_AddStringToObject(eo, "to", r->nextNodeId); cJSON_AddStringToObject(eo, "toPort", "in"); cJSON_AddItemToArray(taken, eo);
        if (nseen > 4096) break;
    }
    for (int k = 0; k < nseen; k++) free(seen[k]); free(seen);
    cJSON_AddItemToObject(root, "takenEdges", taken);
    if (vm->snap_cache) { SnapCache *oc = vm->snap_cache; free(oc->e); free(oc); }
    vm->snap_cache = nc;
    return root;
}
