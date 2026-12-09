// Two manufactured controller revisions and their built-in read-only observer.
// The observer can trace only the child it forks inside this sample executable.
export const nativeSource = String.raw`
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/ptrace.h>
#include <sys/types.h>
#include <sys/user.h>
#include <sys/wait.h>
#include <unistd.h>

#define LIMIT 128
#define LANES 2
#define EMPTY (-1)
#define BUILD_PROBE(name) \\
  __attribute__((noinline, noclone, used)) \\
  void gate_probe_##name(uint32_t job, uint32_t lane, int32_t measure, uint64_t tick) { \\
    __asm__ volatile("int3" : : "D"((uint64_t)job), "S"((uint64_t)lane), \\
                      "d"((uint64_t)(uint32_t)measure), "c"(tick) : "memory"); \\
  }

BUILD_PROBE(request)
BUILD_PROBE(queue)
BUILD_PROBE(open)
BUILD_PROBE(close)
BUILD_PROBE(cutoff)

const uint32_t gate_revision_marker __attribute__((used)) = REVISION;

struct vehicle {
  unsigned id;
  int lane;
  int at;
  int service;
  int priority;
  int due;
  int active;
};

struct lane {
  int capacity;
  int active;
  int queue[LIMIT];
  int size;
};

static struct vehicle work[LIMIT];
static struct lane lanes[LANES];
static int vehicle_count;
static int cutoff;

static int load_work(void) {
  if (scanf("%d%d%d%d", &vehicle_count, &lanes[0].capacity, &lanes[1].capacity, &cutoff) != 4)
    return 0;
  if (vehicle_count < 1 || vehicle_count > LIMIT || cutoff < 0 || cutoff > 100000)
    return 0;
  for (int lane = 0; lane < LANES; lane++) {
    if (lanes[lane].capacity < 1 || lanes[lane].capacity > 8) return 0;
  }
  for (int index = 0; index < vehicle_count; index++) {
    struct vehicle *current = &work[index];
    if (scanf("%u%d%d%d%d", &current->id, &current->lane, &current->at,
          &current->service, &current->priority) != 5) return 0;
    if (!current->id || current->id > 999999 || current->lane < 0 || current->lane >= LANES
        || current->at < 0 || current->at > cutoff || current->service < 1
        || current->service > 10000 || current->priority < 0 || current->priority > 1)
      return 0;
    if (index > 0 && current->at < work[index - 1].at) return 0;
    for (int prior = 0; prior < index; prior++) {
      if (work[prior].id == current->id) return 0;
    }
  }
  char extra;
  return scanf(" %c", &extra) == EOF;
}

static void open_gate(int index, int tick) {
  struct vehicle *current = &work[index];
  struct lane *lane = &lanes[current->lane];
  lane->active++;
  current->active = 1;
  current->due = tick + current->service;
  gate_probe_open(current->id, current->lane, lane->active, tick);
}

static void schedule(int index, int tick) {
  struct vehicle *current = &work[index];
  struct lane *lane = &lanes[current->lane];
  gate_probe_request(current->id, current->lane, current->priority, tick);
  if (lane->active < lane->capacity) {
    open_gate(index, tick);
    return;
  }

  int position = lane->size;
  if (REVISION == 2 && current->priority > 0) {
    while (position > 0 && work[lane->queue[position - 1]].priority < current->priority) {
      lane->queue[position] = lane->queue[position - 1];
      position--;
    }
  }
  lane->queue[position] = index;
  lane->size++;
  gate_probe_queue(current->id, current->lane, position, tick);
}

static int next_close(int through) {
  int chosen = EMPTY;
  for (int index = 0; index < vehicle_count; index++) {
    const struct vehicle *current = &work[index];
    if (current->active && current->due <= through &&
        (chosen == EMPTY || current->due < work[chosen].due)) chosen = index;
  }
  return chosen;
}

static void close_through(int through) {
  for (int index = next_close(through); index != EMPTY; index = next_close(through)) {
    struct vehicle *current = &work[index];
    struct lane *lane = &lanes[current->lane];
    int tick = current->due;
    current->active = 0;
    lane->active--;
    gate_probe_close(current->id, current->lane, lane->active, tick);
    if (lane->size == 0) continue;
    int next = lane->queue[0];
    lane->size--;
    for (int offset = 0; offset < lane->size; offset++)
      lane->queue[offset] = lane->queue[offset + 1];
    open_gate(next, tick);
  }
}

static int child_run(void) {
  if (ptrace(PTRACE_TRACEME, 0, 0, 0) == -1 || raise(SIGSTOP) != 0) return 20;
  for (int index = 0; index < vehicle_count; index++) {
    close_through(work[index].at);
    schedule(index, work[index].at);
  }
  close_through(cutoff);
  gate_probe_cutoff(0, LANES, 0, cutoff);
  return 0;
}

static void put_le(unsigned char *data, uint64_t value, unsigned size) {
  for (unsigned index = 0; index < size; index++) data[index] = (value >> (index * 8)) & 255;
}

static int header(uint64_t bias, uint32_t child) {
  unsigned char data[40] = { 'G','A','T','E','O','B','S','1' };
  put_le(data + 8, 1, 2);
  put_le(data + 10, 48, 2);
  put_le(data + 16, bias, 8);
  put_le(data + 24, child, 4);
  return fwrite(data, 1, sizeof data, stdout) == sizeof data;
}

static int record(uint32_t seq, uint64_t pc, uint32_t job, uint32_t lane, int32_t value, uint64_t tick) {
  unsigned char data[48] = {0};
  put_le(data, seq, 4);
  put_le(data + 8, pc, 8);
  put_le(data + 16, job, 4);
  put_le(data + 20, lane, 4);
  put_le(data + 24, (uint32_t)value, 4);
  put_le(data + 32, tick, 8);
  return fwrite(data, 1, sizeof data, stdout) == sizeof data;
}

static int wait_for(pid_t child, int *status) {
  pid_t result;
  do { result = waitpid(child, status, 0); } while (result == -1 && errno == EINTR);
  return result == child;
}

static int observe(pid_t child, uint64_t bias, int *reaped) {
  int status;
  if (!wait_for(child, &status)) return 30;
  *reaped = WIFEXITED(status) || WIFSIGNALED(status);
  if (!WIFSTOPPED(status) || WSTOPSIG(status) != SIGSTOP) return 30;
  if (ptrace(PTRACE_SETOPTIONS, child, 0, PTRACE_O_EXITKILL) == -1 || !header(bias, child))
    return 31;
  for (uint32_t seq = 0; seq <= LIMIT * 4 + 1; seq++) {
    if (ptrace(PTRACE_CONT, child, 0, 0) == -1 || !wait_for(child, &status)) return 32;
    if (WIFEXITED(status) || WIFSIGNALED(status)) {
      *reaped = 1;
      int code = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
      return record(seq, 0, 0, 0, code, 0) && fflush(stdout) == 0 ? 0 : 33;
    }
    if (!WIFSTOPPED(status) || WSTOPSIG(status) != SIGTRAP) return 34;
    struct user_regs_struct regs;
    if (ptrace(PTRACE_GETREGS, child, 0, &regs) == -1) return 35;
    if (!record(seq, regs.rip, regs.rdi, regs.rsi, regs.rdx, regs.rcx)) return 36;
  }
  return 37;
}

int main(void) {
  if (!load_work()) return 10;
  Dl_info mapping;
  if (!dladdr((void *)gate_probe_request, &mapping)) return 11;
  pid_t child = fork();
  if (child == -1) return 12;
  if (child == 0) _exit(child_run());
  int reaped = 0;
  int result = observe(child, (uintptr_t)mapping.dli_fbase, &reaped);
  if (result != 0) {
    if (!reaped) {
      kill(child, SIGKILL);
      int status;
      wait_for(child, &status);
    }
    fprintf(stderr, "observer failed with status %d\n", result);
  }
  return result;
}
`.replaceAll('\\\\\n', '\\\n');
