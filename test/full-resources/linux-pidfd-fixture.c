// Test-only exact task signal: pidfd opened BEFORE start-time validation.
// Never send a signal by a rediscovered numeric PID.
#define _GNU_SOURCE
#include <sys/syscall.h>
#include <unistd.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <errno.h>
int main(int argc,char **argv) {
    if(argc==2&&strcmp(argv[1],"--sigpipe-default")==0) {
        struct sigaction action;
        if(sigaction(SIGPIPE,NULL,&action)<0)return 6;
        return action.sa_handler==SIG_DFL?0:7;
    }
    if(argc!=3)return 2;
    char *end;errno=0;long pid=strtol(argv[1],&end,10);
    if(errno||*end||pid<=0)return 2;
    unsigned long long expected=strtoull(argv[2],&end,10);
    if(errno||*end||!expected)return 2;
    int handle=(int)syscall(SYS_pidfd_open,(pid_t)pid,0);
    if(handle<0)return 3;
    char name[64],text[4096];
    snprintf(name,sizeof(name),"/proc/%ld/stat",pid);
    int fd=open(name,O_RDONLY|O_CLOEXEC);if(fd<0){close(handle);return 3;}
    ssize_t n=read(fd,text,sizeof(text)-1);close(fd);
    if(n<=0){close(handle);return 3;}text[n]=0;
    char *cursor=strrchr(text,')');if(!cursor){close(handle);return 3;}cursor+=2;
    for(int field=3;field<22;field++){cursor=strchr(cursor,' ');if(!cursor){close(handle);return 3;}cursor++;}
    errno=0;unsigned long long birth=strtoull(cursor,&end,10);
    if(errno||end==cursor||*end!=' '||birth!=expected){close(handle);return 4;}
    int result=(int)syscall(SYS_pidfd_send_signal,handle,SIGKILL,NULL,0);
    close(handle);return result==0?0:5;
}
