#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <signal.h>
#include <stddef.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <unistd.h>

#if !defined(__linux__) || !defined(__x86_64__) || defined(__ILP32__)
#error The Media QPDF launcher requires Linux amd64
#endif

#define QPDF "/usr/local/libexec/media-qpdf/qpdf-terminal"
#define INPUT "/proc/self/fd/3"
#define INPUT_FD 3
#define SETUP_FAILURE 125
#define TIME_LIMIT_SECONDS 15
#define ADDRESS_SPACE_LIMIT_BYTES (128U * 1024U * 1024U)

#define LOAD_FIELD(field) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, field))
#define ARG_LO(n) LOAD_FIELD(args[n])
#define ARG_HI(n) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[n]) + 4)
#define MATCH(value, yes, no) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (value), (yes), (no))
#define ANY_BITS(mask, yes, no) BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, (mask), (yes), (no))
#define ALLOW BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
#define DENY BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)
#define KILL BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS)
#define ALLOW_CALL(call) MATCH(SYS_##call, 0, 1), ALLOW

static int diagnostics_only(int fd) {
    struct stat statbuf;
    int flags = fcntl(fd, F_GETFL);
    if (flags == -1 || fstat(fd, &statbuf) == -1)
        return 0;
    if (S_ISFIFO(statbuf.st_mode))
        return (flags & O_ACCMODE) == O_WRONLY;
    if (!S_ISSOCK(statbuf.st_mode))
        return 0;

    // Node's stdio pipes may use anonymous Unix stream socket pairs.
    struct sockaddr_un local, peer;
    socklen_t local_length = sizeof(local), peer_length = sizeof(peer);
    int type;
    socklen_t type_length = sizeof(type);
    return getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &type_length) == 0 &&
           type == SOCK_STREAM &&
           getsockname(fd, (struct sockaddr *)&local, &local_length) == 0 &&
           getpeername(fd, (struct sockaddr *)&peer, &peer_length) == 0 &&
           local_length == offsetof(struct sockaddr_un, sun_path) &&
           peer_length == offsetof(struct sockaddr_un, sun_path) &&
           local.sun_family == AF_UNIX && peer.sun_family == AF_UNIX;
}

static int setup_files(void) {
    struct stat staged, alias;
    int flags = fcntl(INPUT_FD, F_GETFL);
    if (flags == -1 || (flags & (O_ACCMODE | O_PATH)) != O_RDONLY ||
        fstat(INPUT_FD, &staged) == -1 || !S_ISREG(staged.st_mode) ||
        fcntl(INPUT_FD, F_SETFD, 0) == -1 ||
        !diagnostics_only(STDOUT_FILENO) || !diagnostics_only(STDERR_FILENO) ||
        syscall(SYS_close_range, 4U, UINT_MAX, 0U) == -1 ||
        close(STDIN_FILENO) == -1 ||
        open("/dev/null", O_RDONLY | O_NOFOLLOW) != STDIN_FILENO)
        return 0;

    int input = open(INPUT, O_RDONLY | O_CLOEXEC);
    if (input == -1)
        return 0;
    int same_file = fstat(input, &alias) == 0 &&
                    staged.st_dev == alias.st_dev && staged.st_ino == alias.st_ino;
    return close(input) == 0 && same_file;
}

static int setup_limits(void) {
    const struct rlimit disabled = {0, 0};
    const struct rlimit cpu = {TIME_LIMIT_SECONDS, TIME_LIMIT_SECONDS};
    const struct rlimit address_space = {ADDRESS_SPACE_LIMIT_BYTES, ADDRESS_SPACE_LIMIT_BYTES};
    const struct sigaction default_alarm = {.sa_handler = SIG_DFL};
    sigset_t alarm_signal;
    if (setrlimit(RLIMIT_CORE, &disabled) == -1 ||
        setrlimit(RLIMIT_FSIZE, &disabled) == -1 ||
        setrlimit(RLIMIT_CPU, &cpu) == -1 ||
        setrlimit(RLIMIT_AS, &address_space) == -1 ||
        sigemptyset(&alarm_signal) == -1 ||
        sigaddset(&alarm_signal, SIGALRM) == -1 ||
        sigaction(SIGALRM, &default_alarm, NULL) == -1 ||
        sigprocmask(SIG_UNBLOCK, &alarm_signal, NULL) == -1)
        return 0;

    // The alarm survives exec and bounds this child even if the app exits.
    alarm(TIME_LIMIT_SECONDS);
    return 1;
}

static int enable_filter(void) {
    struct sock_filter filter[] = {
        LOAD_FIELD(arch),
        MATCH(AUDIT_ARCH_X86_64, 1, 0), KILL,
        LOAD_FIELD(nr),
        ANY_BITS(0x40000000U, 0, 1), KILL, // Reject the x32 syscall ABI.

        // These are the read-only loader/validator operations. The default also
        // denies new or inherited sockets' control, IPC and process creation.
        ALLOW_CALL(read),
        ALLOW_CALL(pread64),
        ALLOW_CALL(lseek),
        ALLOW_CALL(fstat),
        ALLOW_CALL(newfstatat),
        ALLOW_CALL(close),
        ALLOW_CALL(access),
        ALLOW_CALL(readlink),
        ALLOW_CALL(mmap),
        ALLOW_CALL(mprotect),
        ALLOW_CALL(munmap),
        ALLOW_CALL(mremap),
        ALLOW_CALL(brk),
        ALLOW_CALL(madvise),
        ALLOW_CALL(arch_prctl),
        ALLOW_CALL(set_tid_address),
        ALLOW_CALL(set_robust_list),
        ALLOW_CALL(rseq),
        ALLOW_CALL(futex),
        ALLOW_CALL(getrandom),
        ALLOW_CALL(getpid),
        ALLOW_CALL(gettid),
        ALLOW_CALL(clock_gettime),
        ALLOW_CALL(rt_sigaction),
        ALLOW_CALL(rt_sigprocmask),
        ALLOW_CALL(rt_sigreturn),
        ALLOW_CALL(execve),
        ALLOW_CALL(exit),
        ALLOW_CALL(exit_group),

        // Open regular input and loader files read-only. No creation or truncation.
        MATCH(SYS_openat, 0, 4),
        ARG_LO(2),
        ANY_BITS(O_ACCMODE | O_CREAT | O_TRUNC | O_APPEND | (O_TMPFILE & ~O_DIRECTORY), 0, 1),
        DENY, ALLOW,

        MATCH(SYS_fcntl, 0, 6),
        ARG_LO(1),
        MATCH(F_GETFD, 3, 0),
        MATCH(F_GETFL, 2, 0),
        MATCH(F_SETFD, 1, 0),
        DENY, ALLOW,

        // glibc queries the child stack limit at startup.
        MATCH(SYS_prlimit64, 0, 8),
        ARG_LO(0),
        MATCH(0, 0, 5),
        ARG_LO(2),
        MATCH(0, 0, 3),
        ARG_HI(2),
        MATCH(0, 0, 1),
        ALLOW, DENY,

        // The only allowed output is to the verified parent diagnostic streams.
        MATCH(SYS_write, 1, 0),
        MATCH(SYS_writev, 0, 5),
        ARG_LO(0),
        MATCH(STDOUT_FILENO, 2, 0),
        MATCH(STDERR_FILENO, 1, 0),
        DENY, ALLOW,
        DENY,
    };
    const struct sock_fprog program = {
        .len = sizeof(filter) / sizeof(filter[0]),
        .filter = filter,
    };
    return prctl(PR_SET_NO_NEW_PRIVS, 1L, 0L, 0L, 0L) == 0 &&
           syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0U, &program) == 0;
}

int main(int argc, char **argv) {
    char *const check[] = {QPDF, "--suppress-recovery", "--check", INPUT, NULL};
    char *const encryption[] = {QPDF, "--is-encrypted", INPUT, NULL};
    char *const environment[] = {NULL};
    char *const *command;
    if (argc != 2)
        return SETUP_FAILURE;
    if (strcmp(argv[1], "check") == 0)
        command = check;
    else if (strcmp(argv[1], "is-encrypted") == 0)
        command = encryption;
    else
        return SETUP_FAILURE;

    if (!setup_files() || !setup_limits() || !enable_filter())
        return SETUP_FAILURE;
    execve(QPDF, command, environment);
    _exit(SETUP_FAILURE);
}
