/*
 * POSIX compatibility shim for the TS3 Linux port.
 * On Windows this header is intentionally empty; Windows builds use the
 * Win32 API directly.
 */
#ifndef TS3SS_COMPAT_H
#define TS3SS_COMPAT_H

#ifndef _WIN32

#define _GNU_SOURCE
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <unistd.h>

#ifndef MAX_PATH
#define MAX_PATH 4096
#endif

typedef int          BOOL;
typedef unsigned int DWORD;
typedef int          LONG;
typedef void*        LPVOID;
typedef void*        HANDLE;
typedef void*        HINSTANCE;

typedef pthread_mutex_t CRITICAL_SECTION;

#define InitializeCriticalSection(p) pthread_mutex_init((p), NULL)
#define EnterCriticalSection(p)      pthread_mutex_lock((p))
#define LeaveCriticalSection(p)      pthread_mutex_unlock((p))
#define DeleteCriticalSection(p)     pthread_mutex_destroy((p))

static inline LONG InterlockedExchange(volatile LONG* dest, LONG value)
{
    return __atomic_exchange_n(dest, value, __ATOMIC_SEQ_CST);
}

/* Same semantics as Win32: if *dest == comparand, *dest = exchange; returns old value. */
static inline LONG InterlockedCompareExchange(volatile LONG* dest, LONG exchange, LONG comparand)
{
    LONG expected = comparand;
    __atomic_compare_exchange_n(dest, &expected, exchange, 0, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST);
    return expected;
}

static inline unsigned long GetCurrentProcessId(void)
{
    return (unsigned long)getpid();
}

#endif /* !_WIN32 */

#endif /* TS3SS_COMPAT_H */
