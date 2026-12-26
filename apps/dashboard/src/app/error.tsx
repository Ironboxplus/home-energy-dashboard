"use client";

export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <main className="mx-auto max-w-xl px-6 py-16"><h1 className="text-4xl font-bold">数据暂时不可用</h1><p className="mt-4 text-xl">最近成功数据会在服务恢复后继续显示。请稍后重试。</p><button type="button" onClick={reset} className="mt-6 min-h-12 rounded-lg bg-blue-700 px-5 text-lg font-semibold text-white">重新读取</button></main>;
}
