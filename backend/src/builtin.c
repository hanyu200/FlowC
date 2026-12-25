#include "flowc.h"
#include <math.h>

const BuiltinInfo BUILTINS[] = {
    {"printf", "stdio.h", "int", "const char *fmt,...", 0, 1},
    {"puts", "stdio.h", "int", "const char *s", 1, 0},
    {"putchar", "stdio.h", "int", "int c", 2, 0},
    {"sprintf", "stdio.h", "int", "char *buf,const char *fmt,...", 3, 1},
    {"snprintf", "stdio.h", "int", "char *buf,unsigned long n,const char *fmt,...", 4, 1},
    {"malloc", "stdlib.h", "void *", "unsigned long size", 5, 0},
    {"calloc", "stdlib.h", "void *", "unsigned long n,unsigned long size", 6, 0},
    {"realloc", "stdlib.h", "void *", "void *p,unsigned long size", 7, 0},
    {"free", "stdlib.h", "void", "void *p", 8, 0},
    {"abs", "stdlib.h", "int", "int x", 9, 0},
    {"rand", "stdlib.h", "int", "", 10, 0},
    {"srand", "stdlib.h", "void", "unsigned int seed", 11, 0},
    {"exit", "stdlib.h", "void", "int code", 12, 0},
    {"atoi", "stdlib.h", "int", "const char *s", 13, 0},
    {"strlen", "string.h", "unsigned long", "const char *s", 14, 0},
    {"strcmp", "string.h", "int", "const char *a,const char *b", 15, 0},
    {"strncmp", "string.h", "int", "const char *a,const char *b,unsigned long n", 16, 0},
    {"strcpy", "string.h", "char *", "char *dst,const char *src", 17, 0},
    {"strncpy", "string.h", "char *", "char *dst,const char *src,unsigned long n", 18, 0},
    {"strcat", "string.h", "char *", "char *dst,const char *src", 19, 0},
    {"strchr", "string.h", "char *", "const char *s,int c", 20, 0},
    {"memset", "string.h", "void *", "void *p,int c,unsigned long n", 21, 0},
    {"memcpy", "string.h", "void *", "void *dst,const void *src,unsigned long n", 22, 0},
    {"isdigit", "ctype.h", "int", "int c", 23, 0},
    {"isalpha", "ctype.h", "int", "int c", 24, 0},
    {"isspace", "ctype.h", "int", "int c", 25, 0},
    {"toupper", "ctype.h", "int", "int c", 26, 0},
    {"tolower", "ctype.h", "int", "int c", 27, 0},
    {"scanf", "stdio.h", "int", "const char *fmt,...", 28, 1},
    {"getchar", "stdio.h", "int", "", 29, 0},
    {"sqrt", "math.h", "double", "double x", 30, 0},
    {"fabs", "math.h", "double", "double x", 31, 0},
    {"pow", "math.h", "double", "double x,double y", 32, 0},
    {"floor", "math.h", "double", "double x", 33, 0},
    {"ceil", "math.h", "double", "double x", 34, 0},
};
const int NBUILTINS = (int)(sizeof(BUILTINS) / sizeof(BUILTINS[0]));
const BuiltinInfo *builtin_find(const char *name) { for (int i = 0; i < NBUILTINS; i++) if (strcmp(BUILTINS[i].name, name) == 0) return &BUILTINS[i]; return NULL; }
const BuiltinInfo *builtin_by_id(int id) { for (int i = 0; i < NBUILTINS; i++) if (BUILTINS[i].id == id) return &BUILTINS[i]; return NULL; }
