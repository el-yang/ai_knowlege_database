import { useEffect, useRef, useState } from 'react'
import { useAuth } from '../auth/AuthContext'
import { ChatArea } from '../components/ChatArea'
import { Composer } from '../components/Composer'
import { Sidebar } from '../components/Sidebar'
import { useChat } from '../hooks/useChat'

export function ChatPage() {
  const { user, logout } = useAuth()
  const {
    messages,
    draft,
    setDraft,
    sessionId,
    sessions,
    sessionsLoading,
    sessionsError,
    attachment,
    webSearch,
    sending,
    uploading,
    send,
    stopSending,
    toggleWebSearch,
    uploadSelectedFile,
    clearAttachment,
    newChat,
    openSession,
    deleteSession,
  } = useChat()

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  // 移动端侧边栏抽屉：桌面端由 CSS 常驻展示，这里只控制小屏抽屉的开合
  const [sidebarOpen, setSidebarOpen] = useState(false)

  // 仅桌面端自动聚焦：移动端聚焦会强制弹出软键盘，压缩可视区域并遮挡消息
  const focusComposerIfDesktop = () => {
    if (window.matchMedia('(min-width: 901px)').matches) {
      textareaRef.current?.focus()
    }
  }

  // 回答结束后把焦点还给输入框，方便连续追问
  useEffect(() => {
    if (!sending && !sidebarOpen) {
      focusComposerIfDesktop()
    }
  }, [sending, sidebarOpen])

  // 视口变宽到桌面断点后收起抽屉，避免遮罩残留在宽屏上
  useEffect(() => {
    const mediaQuery = window.matchMedia('(min-width: 901px)')
    const handleChange = () => {
      if (mediaQuery.matches) {
        setSidebarOpen(false)
      }
    }
    handleChange()
    mediaQuery.addEventListener('change', handleChange)
    return () => mediaQuery.removeEventListener('change', handleChange)
  }, [])

  // 抽屉打开时锁定背景滚动，并支持 Esc 关闭
  useEffect(() => {
    if (!sidebarOpen) {
      return
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSidebarOpen(false)
      }
    }

    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    window.addEventListener('keydown', handleKeyDown)

    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [sidebarOpen])

  const handleNewChat = () => {
    newChat()
    setSidebarOpen(false)
    focusComposerIfDesktop()
  }

  const handleOpenSession = (targetSessionId: string) => {
    setSidebarOpen(false)
    void openSession(targetSessionId)
  }

  return (
    <div className="app-page">
      <Sidebar
        user={user}
        sessions={sessions}
        sessionsLoading={sessionsLoading}
        sessionsError={sessionsError}
        activeSessionId={sessionId}
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        onNewChat={handleNewChat}
        onOpenSession={handleOpenSession}
        onDeleteSession={deleteSession}
        onLogout={logout}
      />

      <main className="main">
        <div className="header">
          <button
            type="button"
            className="menu-btn"
            aria-label="打开会话侧边栏"
            aria-expanded={sidebarOpen}
            aria-controls="app-sidebar"
            onClick={() => setSidebarOpen(true)}
          >
            <svg
              className="menu-icon"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M4 7h16M4 12h16M4 17h16" />
            </svg>
          </button>
          <div className="header-text">
            <div className="header-title">企业知识库智能问答</div>
            <div className="header-desc">上传资料、联网搜索和提问都在底部输入框完成</div>
          </div>
        </div>

        <ChatArea messages={messages} />

        <Composer
          draft={draft}
          onDraftChange={setDraft}
          onSend={send}
          onStop={stopSending}
          sending={sending}
          uploading={uploading}
          webSearch={webSearch}
          onToggleWebSearch={toggleWebSearch}
          attachment={attachment}
          onSelectFile={uploadSelectedFile}
          onClearAttachment={clearAttachment}
          textareaRef={textareaRef}
        />
      </main>
    </div>
  )
}
