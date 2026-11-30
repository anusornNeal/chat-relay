// Linux native job supervisor: trusted PID namespace init, never an arbitrary
// payload as PID 1. A private procfs mount keeps ordinary PID APIs coherent.
// No host mount changes, privileged daemon, external tools or dependencies.
// The private framed stdout channel is never inherited by payload processes.
#define _GNU_SOURCE
#include <sys/types.h>
#include <sys/stat.h>
#include <sys/file.h>
#include <sys/wait.h>
#include <sys/prctl.h>
#include <sys/mount.h>
#include <sys/syscall.h>
#include <sched.h>
#include <poll.h>
#include <signal.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <limits.h>

#define GUARD_SIZE 160
#define DATA_SIZE 8192
#define FRAME_SIZE (DATA_SIZE + 5)
static const unsigned char magic[8] = {'R','L','Y','L','N','X','1',0};
struct guard { int fd; unsigned char bytes[GUARD_SIZE]; };
struct ns_identity { uint64_t dev, ino; };
static pid_t owned_init = -1; // A direct, not-yet-reaped child; never a PID lookup.
static int init_pidfd = -1, gate_writer = -1;

static void put32(unsigned char *p, uint32_t n) {
    for (unsigned i=0;i<4;i++) p[i]=(unsigned char)(n>>(8*i));
}
static void put64(unsigned char *p, uint64_t n) {
    for (unsigned i=0;i<8;i++) p[i]=(unsigned char)(n>>(8*i));
}
static uint32_t get32(const unsigned char *p) {
    uint32_t n=0; for (unsigned i=0;i<4;i++) n|=(uint32_t)p[i]<<(8*i); return n;
}
static uint64_t get64(const unsigned char *p) {
    uint64_t n=0; for (unsigned i=0;i<8;i++) n|=(uint64_t)p[i]<<(8*i); return n;
}
static int invalid(void) { errno=EINVAL; return -1; }
static int write_all(int fd, const void *data, size_t n) {
    const unsigned char *p=data;
    while(n) { ssize_t done=write(fd,p,n); if(done<0&&errno==EINTR)continue;
        if(done<=0)return -1;
        p+=done; n-=(size_t)done; }
    return 0;
}
static int pwrite_all(int fd, const void *data, size_t n, off_t offset) {
    const unsigned char *p=data;
    while(n) { ssize_t done=pwrite(fd,p,n,offset); if(done<0&&errno==EINTR)continue;
        if(done<=0)return -1;
        p+=done; n-=(size_t)done; offset+=done; }
    return 0;
}
static int read_text(const char *name, char *buffer, size_t size) {
    int fd=open(name,O_RDONLY|O_CLOEXEC); if(fd<0)return -1;
    size_t used=0; int result=0;
    for(;;) {
        ssize_t n=read(fd,buffer+used,size-1-used);
        if(n<0&&errno==EINTR)continue;
        if(n<0){result=-1;break;}
        if(!n)break;
        used+=(size_t)n;
        if(used==size-1){errno=EOVERFLOW;result=-1;break;}
    }
    int saved=errno; close(fd); errno=saved;
    if(result<0)return -1;
    buffer[used]=0; return 0;
}
static int write_text(const char *name, const char *text) {
    int fd=open(name,O_WRONLY|O_CLOEXEC); if(fd<0)return -1;
    int result=write_all(fd,text,strlen(text)),saved=errno;
    close(fd);errno=saved;return result;
}
static int nonblocking(int fd) {
    int flags=fcntl(fd,F_GETFL); return flags<0?-1:fcntl(fd,F_SETFL,flags|O_NONBLOCK);
}
static uint64_t millis(void) {
    struct timespec now; if(clock_gettime(CLOCK_MONOTONIC,&now)<0)return 0;
    return (uint64_t)now.tv_sec*1000+(uint64_t)now.tv_nsec/1000000;
}
static int frame(unsigned char tag, const unsigned char *data, size_t length) {
    unsigned char buffer[FRAME_SIZE];
    if(length>DATA_SIZE)return invalid();
    put32(buffer,(uint32_t)length+1);buffer[4]=tag;
    if(length)memcpy(buffer+5,data,length);
    return write_all(STDOUT_FILENO,buffer,length+5);
}
static int current_namespace(struct ns_identity *identity) {
    // Reject a procfs mounted for a different PID namespace. Recovery must
    // interpret recorded numeric IDs in the exact namespace used at launch.
    char text[4096],*end;
    if(read_text("/proc/self/stat",text,sizeof(text))<0)return -1;
    errno=0;long pid=strtol(text,&end,10);
    if(errno||end==text||pid!=(long)getpid())return invalid();
    struct stat st;if(stat("/proc/self/ns/pid",&st)<0)return -1;
    identity->dev=(uint64_t)st.st_dev;identity->ino=(uint64_t)st.st_ino;return 0;
}
static int boot_identity(unsigned char out[36]) {
    char text[64];if(read_text("/proc/sys/kernel/random/boot_id",text,sizeof(text))<0)return -1;
    if(strlen(text)!=37||text[36]!='\n')return invalid();
    for(size_t i=0;i<36;i++) {
        int separator=i==8||i==13||i==18||i==23;
        if(separator?text[i]!='-':!((text[i]>='0'&&text[i]<='9')||(text[i]>='a'&&text[i]<='f')))return invalid();
    }
    memcpy(out,text,36);return 0;
}
static int process_identity(pid_t pid, uint64_t *birth, struct ns_identity *ns) {
    char name[64],text[4096],*end;
    if(snprintf(name,sizeof(name),"/proc/%ld/stat",(long)pid)>=(int)sizeof(name))return invalid();
    if(read_text(name,text,sizeof(text))<0)return -1;
    errno=0;long found=strtol(text,&end,10);
    if(errno||end==text||found!=(long)pid)return invalid();
    char *cursor=strrchr(text,')');if(!cursor||cursor[1]!=' ')return invalid();
    cursor+=2;
    for(int field=3;field<22;field++) {cursor=strchr(cursor,' ');if(!cursor)return invalid();cursor++;}
    errno=0;unsigned long long value=strtoull(cursor,&end,10);
    if(errno||end==cursor||*end!=' '||!value)return invalid();
    *birth=(uint64_t)value;
    if(snprintf(name,sizeof(name),"/proc/%ld/ns/pid",(long)pid)>=(int)sizeof(name))return invalid();
    struct stat st;if(stat(name,&st)<0)return -1;
    ns->dev=(uint64_t)st.st_dev;ns->ino=(uint64_t)st.st_ino;return 0;
}
static int open_pidfd(pid_t pid) { return (int)syscall(SYS_pidfd_open,pid,0); }
static int stop_init(void) {
    if(init_pidfd>=0) {
        if(syscall(SYS_pidfd_send_signal,init_pidfd,SIGKILL,NULL,0)==0||errno==ESRCH)return 0;
        return -1;
    }
    // Only before obtaining pidfd: this is our live direct child, not a
    // rediscovered PID. It is never reaped without clearing owned_init.
    if(owned_init>0&&(kill(owned_init,SIGKILL)==0||errno==ESRCH))return 0;
    return owned_init<0?0:-1;
}
static int guard_open(struct guard *g,const char *name) {
    if(name[0]!='/')return invalid();
    char *resolved=realpath(name,NULL);if(!resolved)return -1;
    int canonical=strcmp(name,resolved)==0;free(resolved);if(!canonical)return invalid();
    g->fd=open(name,O_RDWR|O_CLOEXEC|O_NOFOLLOW);if(g->fd<0)return -1;
    struct stat st;
    if(fstat(g->fd,&st)<0)return -1;
    if(!S_ISREG(st.st_mode)||st.st_size!=GUARD_SIZE||st.st_nlink!=1||
       st.st_uid!=geteuid()||(st.st_mode&0777)!=0600)return invalid();
    if(flock(g->fd,LOCK_EX|LOCK_NB)<0)return -1;
    ssize_t n=pread(g->fd,g->bytes,GUARD_SIZE,0);if(n!=GUARD_SIZE)return invalid();
    if(memcmp(g->bytes,magic,8)||g->bytes[8]>2||(g->bytes[8]==2&&g->bytes[9]>3))return invalid();
    for(size_t i=14;i<78;i++)if(!((g->bytes[i]>='0'&&g->bytes[i]<='9')||(g->bytes[i]>='a'&&g->bytes[i]<='f')))return invalid();
    const char *base=strrchr(name,'/');if(!base||strlen(++base)!=70||memcmp(base,g->bytes+14,64)||strcmp(base+64,".guard"))return invalid();
    if(g->bytes[158]||g->bytes[159])return invalid();
    return 0;
}
static int guard_started(struct guard *g, const unsigned char boot[36],
                         struct ns_identity parent, pid_t init, uint64_t birth,
                         struct ns_identity child) {
    if(g->fd<0)return 0;
    if(g->bytes[8]!=0)return invalid();
    memcpy(g->bytes+78,boot,36);put64(g->bytes+114,parent.dev);put64(g->bytes+122,parent.ino);
    put32(g->bytes+130,(uint32_t)init);put64(g->bytes+134,birth);
    put64(g->bytes+142,child.dev);put64(g->bytes+150,child.ino);
    if(pwrite_all(g->fd,g->bytes+78,80,78)<0||fsync(g->fd)<0)return -1;
    unsigned char started=1;
    if(pwrite_all(g->fd,&started,1,8)<0||fsync(g->fd)<0)return -1;
    g->bytes[8]=1;return 0;
}
static int guard_complete(struct guard *g,unsigned char reason,uint32_t code) {
    if(g->fd<0)return 0;
    g->bytes[9]=reason;put32(g->bytes+10,code);
    if(pwrite_all(g->fd,g->bytes+9,5,9)<0||fsync(g->fd)<0)return -1;
    unsigned char stopped=2;
    if(pwrite_all(g->fd,&stopped,1,8)<0||fsync(g->fd)<0)return -1;
    g->bytes[8]=2;return 0;
}
static int reconcile(const char *name) {
    struct guard g={.fd=-1};
    if(guard_open(&g,name)<0)return -1;
    if(g.bytes[8]==0) {
        // Exclusive OS lock + durable tombstone closes a delayed launch gate.
        if(guard_complete(&g,1,0)<0)return -1;
    } else if(g.bytes[8]==1) {
        unsigned char boot[36];struct ns_identity parent,child;uint64_t birth=0;
        if(boot_identity(boot)<0||current_namespace(&parent)<0)return -1;
        if(memcmp(boot,g.bytes+78,36)||parent.dev!=get64(g.bytes+114)||parent.ino!=get64(g.bytes+122))return invalid();
        uint32_t number=get32(g.bytes+130);
        if(number==0||number>INT_MAX||!get64(g.bytes+134)||!get64(g.bytes+150))return invalid();
        int fd=open_pidfd((pid_t)number),stopped=0;
        if(fd<0) {
            if(errno!=ESRCH)return -1;
            // Not a generic missing-PID inference. This exact durable record
            // attests a gated, trusted namespace PID1. The kernel reaps it only
            // after zap_pid_ns_processes() kills AND waits for every member.
            // Matching boot and observer namespace make ESRCH comparable.
            stopped=1;
        } else {
            struct pollfd event={.fd=fd,.events=POLLIN};
            int status=poll(&event,1,0);
            if(status<0){close(fd);return -1;}
            if(event.revents&POLLIN)stopped=1;
            else if(process_identity((pid_t)number,&birth,&child)==0) {
                if(birth!=get64(g.bytes+134)) {
                    // PID reuse proves the recorded init was reaped; never
                    // signal, attach to, or otherwise affect the replacement.
                    stopped=1;
                } else if(child.dev!=get64(g.bytes+142)||child.ino!=get64(g.bytes+150)) {
                    close(fd);return invalid();
                }
            } else {
                // Proc disappearance/read denial alone is not proof.
                event.revents=0;status=poll(&event,1,0);
                if(status>=0&&(event.revents&POLLIN))stopped=1;
            }
            close(fd);
        }
        if(!stopped){errno=EBUSY;return -1;}
        // The tree stopped, but a crashed supervisor did not supply an exit
        // result or a cancellation receipt. Preserve unknown command outcome.
        if(guard_complete(&g,3,0)<0)return -1;
    }
    int result=frame('K',g.bytes+9,5),saved=errno;close(g.fd);errno=saved;return result;
}
static int new_namespaces(void) {
    uid_t uid=getuid();gid_t gid=getgid();char map[128];
    if(uid!=geteuid()||gid!=getegid())return invalid();
    if(unshare(CLONE_NEWUSER|CLONE_NEWPID)<0)return -1;
    // Preserve the user's numeric UID/GID inside the namespace. The guardian
    // gains only namespace-scoped capabilities; no host privilege is added.
    snprintf(map,sizeof(map),"%lu %lu 1\n",(unsigned long)uid,(unsigned long)uid);
    if(write_text("/proc/self/uid_map",map)<0)return -1;
    if(write_text("/proc/self/setgroups","deny\n")<0)return -1;
    snprintf(map,sizeof(map),"%lu %lu 1\n",(unsigned long)gid,(unsigned long)gid);
    return write_text("/proc/self/gid_map",map);
}
static void namespace_init(int gate,int status,int out,int error,char **args) {
    // Never exec payload as PID1. The gate closes the parent-death race:
    // if guardian died before prctl, EOF prevents any payload from launching.
    if(getpid()!=1||prctl(PR_SET_PDEATHSIG,SIGKILL)<0)_exit(124);
    // Only PID1 enters this private mount namespace. The guardian retains its
    // observer procfs for outer PID/start-time and namespace identity checks.
    if(unshare(CLONE_NEWNS)<0||mount(NULL,"/",NULL,MS_REC|MS_PRIVATE,NULL)<0||
       mount("proc","/proc","proc",MS_NOSUID|MS_NOEXEC|MS_NODEV,NULL)<0)_exit(124);
    unsigned char ready='I';
    if(write_all(status,&ready,1)<0)_exit(124);
    unsigned char go=0;ssize_t n;
    do{n=read(gate,&go,1);}while(n<0&&errno==EINTR);
    close(gate);if(n!=1||go!='G')_exit(124);
    pid_t payload=fork();
    if(payload<0)_exit(124);
    if(payload==0) {
        close(status);
        int input=open("/dev/null",O_RDONLY|O_CLOEXEC);if(input<0)_exit(127);
        if(dup2(input,STDIN_FILENO)<0||dup2(out,STDOUT_FILENO)<0||dup2(error,STDERR_FILENO)<0)_exit(127);
        // dup2(fd,fd) preserves CLOEXEC; /dev/null normally opens as fd 0.
        if(fcntl(STDIN_FILENO,F_SETFD,0)<0)_exit(127);
        if(input>2)close(input);
        if(out>2)close(out);
        if(error>2)close(error);
        // exec preserves ignored dispositions. Only the trusted supervisors
        // ignore SIGPIPE; ordinary payload pipelines require its default.
        if(signal(SIGPIPE,SIG_DFL)==SIG_ERR)_exit(127);
        execv(args[0],args);
        _exit(127);
    }
    close(out);close(error);
    int result;pid_t found;
    do{found=waitpid(payload,&result,0);}while(found<0&&errno==EINTR);
    if(found!=payload)_exit(124);
    uint32_t code=WIFEXITED(result)?(uint32_t)WEXITSTATUS(result):WIFSIGNALED(result)?128u+(uint32_t)WTERMSIG(result):125u;
    unsigned char receipt[5]={'D',0,0,0,0};put32(receipt+1,code);
    if(write_all(status,receipt,sizeof(receipt))<0)_exit(124);
    close(status);
    // Exiting namespace init makes the kernel kill/reap ALL remaining members,
    // including double forks and setsid daemons. Guardian waitpid is the fence.
    _exit(0);
}
static int await_init_ready(int status,uint64_t deadline) {
    while(millis()<deadline) {
        struct pollfd events[3]={{.fd=status,.events=POLLIN},{.fd=STDIN_FILENO,.events=POLLIN},{.fd=init_pidfd,.events=POLLIN}};
        int result=poll(events,3,50);if(result<0&&errno==EINTR)continue;if(result<0)return -1;
        if(events[1].revents&(POLLIN|POLLHUP|POLLERR)){errno=ECANCELED;return -1;}
        if(events[0].revents&POLLIN) {
            unsigned char ready;ssize_t n=read(status,&ready,1);
            return n==1&&ready=='I'?0:invalid();
        }
        if((events[0].revents&(POLLHUP|POLLERR))||(events[2].revents&POLLIN)){errno=ECHILD;return -1;}
    }
    errno=ETIMEDOUT;return -1;
}
static int supervise(uint64_t timeout,char **args,struct guard *guard) {
    unsigned char boot[36];struct ns_identity parent,child;uint64_t birth;
    if(boot_identity(boot)<0||current_namespace(&parent)<0)return -1;
    if(guard->fd>=0&&guard->bytes[8]!=0)return invalid();
    int output[2],errors[2],status[2],gate[2];
    if(pipe2(output,O_CLOEXEC)<0||pipe2(errors,O_CLOEXEC)<0||pipe2(status,O_CLOEXEC)<0||pipe2(gate,O_CLOEXEC)<0)return -1;
    if(new_namespaces()<0)return -1;
    owned_init=fork();if(owned_init<0)return -1;
    if(owned_init==0) {
        close(output[0]);close(errors[0]);close(status[0]);close(gate[1]);
        if(guard->fd>=0)close(guard->fd);
        close(STDIN_FILENO);close(STDOUT_FILENO);close(STDERR_FILENO);
        namespace_init(gate[0],status[1],output[1],errors[1],args);
        _exit(124);
    }
    gate_writer=gate[1];
    close(output[1]);close(errors[1]);close(status[1]);close(gate[0]);
    init_pidfd=open_pidfd(owned_init);if(init_pidfd<0)return -1;
    uint64_t started=millis();if(!started)return invalid();
    if(await_init_ready(status[0],started+(timeout<10000?timeout:10000))<0)return -1;
    if(syscall(SYS_pidfd_send_signal,init_pidfd,0,NULL,0)<0)return -1;
    if(process_identity(owned_init,&birth,&child)<0)return -1;
    if(parent.dev==child.dev&&parent.ino==child.ino)return invalid();
    if(guard_started(guard,boot,parent,owned_init,birth,child)<0)return -1;
    unsigned char ready[12];put32(ready,(uint32_t)owned_init);put64(ready+4,birth);
    if(frame('R',ready,sizeof(ready))<0)return -1;
    unsigned char go='G';if(write_all(gate_writer,&go,1)<0)return -1;
    close(gate_writer);gate_writer=-1;
    if(nonblocking(STDIN_FILENO)<0||nonblocking(STDOUT_FILENO)<0||nonblocking(output[0])<0||
       nonblocking(errors[0])<0||nonblocking(status[0])<0)return -1;
    unsigned char pending[FRAME_SIZE],receipt[6];size_t pending_size=0,pending_at=0,receipt_size=0;
    int out_fd=output[0],err_fd=errors[0],status_fd=status[0],control_fd=STDIN_FILENO,reaped=0,final_queued=0,turn=0;
    unsigned char reason=0;uint32_t code=0;
    for(;;) {
        if(!reaped) {
            int exit_status;pid_t result=waitpid(owned_init,&exit_status,WNOHANG);
            if(result==owned_init){reaped=1;owned_init=-1;}
            else if(result<0&&errno!=EINTR)return -1;
        }
        if(!reaped&&reason==0&&millis()-started>=timeout){reason=2;if(stop_init()<0)return -1;}
        if(reaped&&out_fd<0&&err_fd<0&&status_fd<0&&!pending_size&&!final_queued) {
            if(reason==0) {
                if(receipt_size==5&&receipt[0]=='D')code=get32(receipt+1);
                else reason=3;
            }
            if(guard_complete(guard,reason,code)<0)return -1;
            put32(pending,6);pending[4]='F';pending[5]=reason;put32(pending+6,code);
            pending_size=10;pending_at=0;final_queued=1;
        }
        if(final_queued&&!pending_size)return 0;
        struct pollfd events[5]={
            {.fd=control_fd,.events=POLLIN},
            {.fd=status_fd,.events=POLLIN},
            {.fd=pending_size?STDOUT_FILENO:-1,.events=POLLOUT},
            {.fd=pending_size?-1:out_fd,.events=POLLIN},
            {.fd=pending_size?-1:err_fd,.events=POLLIN}
        };
        int polled=poll(events,5,25);if(polled<0&&errno==EINTR)continue;if(polled<0)return -1;
        if(events[0].revents&(POLLIN|POLLHUP|POLLERR)) {
            unsigned char command;ssize_t n=read(control_fd,&command,1);
            if(n>=0||(errno!=EAGAIN&&errno!=EINTR)) {
                control_fd=-1;
                if(!reaped&&reason==0){reason=1;if(stop_init()<0)return -1;}
            }
        }
        if(events[1].revents&(POLLIN|POLLHUP|POLLERR)) {
            if(receipt_size==sizeof(receipt))return invalid();
            ssize_t n=read(status_fd,receipt+receipt_size,sizeof(receipt)-receipt_size);
            if(n==0){close(status_fd);status_fd=-1;}
            else if(n>0)receipt_size+=(size_t)n;
            else if(errno!=EAGAIN&&errno!=EINTR)return -1;
        }
        if(pending_size&&(events[2].revents&(POLLOUT|POLLHUP|POLLERR))) {
            ssize_t n=write(STDOUT_FILENO,pending+pending_at,pending_size-pending_at);
            if(n>0){pending_at+=(size_t)n;if(pending_at==pending_size){pending_at=0;pending_size=0;}}
            else if(n==0||(errno!=EAGAIN&&errno!=EINTR))return -1;
        }
        if(!pending_size&&!final_queued) {
            // One bounded frame at a time; control and timeout stay responsive
            // even if the Core reader stalls. Alternate streams fairly.
            for(int index=0;index<2;index++) {
                int which=(turn+index)%2,slot=which+3,*fd=which?&err_fd:&out_fd;
                if(*fd<0||!(events[slot].revents&(POLLIN|POLLHUP|POLLERR)))continue;
                ssize_t n=read(*fd,pending+5,DATA_SIZE);
                if(n==0){close(*fd);*fd=-1;}
                else if(n>0){put32(pending,(uint32_t)n+1);pending[4]=which?'E':'O';pending_size=(size_t)n+5;pending_at=0;turn=1-which;break;}
                else if(errno!=EAGAIN&&errno!=EINTR)return -1;
            }
        }
    }
}
int main(int argc,char **argv) {
    signal(SIGPIPE,SIG_IGN);
    struct guard guard={.fd=-1};int offset=1,result=-1;
    if(argc==3&&strcmp(argv[1],"--reconcile")==0)result=reconcile(argv[2]);
    else {
        if(argc>2&&strcmp(argv[1],"--guard")==0) {
            if(guard_open(&guard,argv[2])<0)goto failed;
            offset=3;
        }
        if(argc-offset<2||argv[offset+1][0]!='/'){invalid();goto failed;}
        char *end;errno=0;unsigned long timeout=strtoul(argv[offset],&end,10);
        if(errno||end==argv[offset]||*end||timeout<1000||timeout>1800000){invalid();goto failed;}
        result=supervise((uint64_t)timeout,argv+offset+1,&guard);
    }
    if(result==0)return 0;
failed:
    { int saved=errno;
      if(gate_writer>=0)close(gate_writer);
      (void)stop_init();
      // Errors never assert tree stop. Closing this guardian arms PID1 death
      // or closes its prelaunch gate; later recovery still needs kernel proof.
      unsigned char code[4];put32(code,(uint32_t)saved);
      (void)nonblocking(STDOUT_FILENO);(void)frame('X',code,sizeof(code));
    }
    return 1;
}
