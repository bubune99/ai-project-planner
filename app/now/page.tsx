"use client"

/** /now: what is being worked on, and cards moving across the board. Drawn by components/now; rules in lib/work/now-view.ts. */
import { DashboardLayout } from "@/components/navigation"
import { NowView } from "@/components/now/NowView"

export default function NowPage() {
  return (
    <DashboardLayout>
      <div className="j-content"><NowView /></div>
    </DashboardLayout>
  )
}
