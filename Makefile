CC ?= gcc
CFLAGS ?= -std=gnu11 -O2 -g -Wall -Wextra -Wno-unused-parameter -Wno-unused-function -Wno-unused-variable -Wno-missing-field-initializers
CPPFLAGS = -Ibackend/src -Ibackend/third_party/cJSON
LDLIBS = -lcurl -lm
SRC = $(wildcard backend/src/*.c) backend/third_party/cJSON/cJSON.c
HDR = backend/src/flowc.h backend/src/vm_runtime.inc

flowc: $(SRC) $(HDR)
	$(CC) $(CFLAGS) $(CPPFLAGS) -o $@ $(SRC) $(LDLIBS)

flowc.exe: $(SRC) $(HDR)
	$(CC) $(CFLAGS) -D_WIN32_WINNT=0x0A00 $(CPPFLAGS) -o $@ $(SRC) -lwinhttp -lws2_32 -lm

.PHONY: clean test
clean:
	rm -f flowc flowc.exe
