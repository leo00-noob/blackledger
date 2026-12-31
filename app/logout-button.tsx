"use client"

import * as React from "react"
import { LogOut } from "lucide-react"
import { Button } from "@/components/ui/button"

export function LogoutButton() {
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  async function logout() {
    setPending(true)
    setError(null)
    try {
      const response = await fetch("/api/login", { method: "DELETE", cache: "no-store" })
      if (!response.ok) throw new Error("로그아웃에 실패했습니다. 다시 시도해 주세요.")
      window.location.replace("/login")
    } catch {
      setError("로그아웃에 실패했습니다. 다시 시도해 주세요.")
      setPending(false)
    }
  }

  return (
    <div>
      <Button type="button" variant="ghost" size="icon-sm" disabled={pending}
        onClick={logout} className="rounded-none" aria-label="로그아웃" title="로그아웃">
        <LogOut className="size-4" />
      </Button>
      {error ? <p role="alert" className="absolute right-4 top-16 border border-red-300 bg-white p-2 text-xs text-red-700">{error}</p> : null}
    </div>
  )
}
