// 测试夹具：worker/scheduler 尚未就绪/不 import 其实现时，验证 main.mjs 的 scheduler 接线
// 把正确的 deps 传给工厂（store 契约、RunnerPort runner、config），并调用 start()。
// 只服务于 worker/observer/main-wiring.test.mjs。

export function createFleetScheduler(deps = {}) {
  return {
    deps,
    startCalled: false,
    start() {
      this.startCalled = true
    },
    stop() {},
    async tick() {
      return { launched: 0, launchFailed: 0, timeoutResumed: 0, timeoutFailed: 0 }
    }
  }
}
