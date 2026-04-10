type PromiseWithResolvers<T> = {
  promise: Promise<T>
  reject: (reason?: unknown) => void
  resolve: (value: T | PromiseLike<T>) => void
}

declare global {
  interface PromiseConstructor {
    withResolvers?<T>(): PromiseWithResolvers<T>
  }
}

const promiseConstructor = Promise as PromiseConstructor

if (typeof promiseConstructor.withResolvers !== 'function') {
  Object.defineProperty(promiseConstructor, 'withResolvers', {
    configurable: true,
    value<T>(): PromiseWithResolvers<T> {
      let resolve!: (value: T | PromiseLike<T>) => void
      let reject!: (reason?: unknown) => void

      const promise = new Promise<T>((nextResolve, nextReject) => {
        resolve = nextResolve
        reject = nextReject
      })

      return { promise, resolve, reject }
    },
    writable: true,
  })
}

const urlConstructor = URL as typeof URL & {
  parse?: (url: string | URL, base?: string | URL) => URL | null
}

if (typeof urlConstructor.parse !== 'function') {
  Object.defineProperty(urlConstructor, 'parse', {
    configurable: true,
    value(url: string | URL, base?: string | URL) {
      try {
        return base === undefined
          ? new URL(String(url))
          : new URL(String(url), String(base))
      } catch {
        return null
      }
    },
    writable: true,
  })
}

export {}
