import { Copy } from 'lucide-react'
import { useRef, useState } from 'react'
import { copyTextToClipboard } from '../transfer/clipboard.ts'

export function SendFailureLog({ log }: { log: string }) {
  const detailsRef = useRef<HTMLDetailsElement>(null)
  const [copyStatus, setCopyStatus] = useState('')

  const copyLog = async () => {
    try {
      await copyTextToClipboard(log)
      setCopyStatus('日志已复制')
    } catch {
      if (detailsRef.current) detailsRef.current.open = true
      setCopyStatus('复制失败，请手动选择日志内容。')
    }
  }

  return (
    <>
      <details className="feedback-popover__diagnostics" ref={detailsRef}>
        <summary>查看错误详情</summary>
        <textarea aria-label="发送错误日志" readOnly rows={6} value={log} />
      </details>
      <div className="feedback-popover__actions feedback-popover__log-actions">
        <button
          className="feedback-popover__action"
          type="button"
          onClick={copyLog}
        >
          <Copy aria-hidden="true" />
          复制日志
        </button>
        <output>{copyStatus}</output>
      </div>
    </>
  )
}
