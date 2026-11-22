import { useEffect, useRef, useState } from 'react'

import type { ViewerSettings } from './settingsStore'

export function ViewerSettingsPanel({
  open,
  settings,
  onChange,
  onUseView,
  onGoToStart,
  onReset,
  onClose,
  antialiasAvailable = true,
}: {
  open: boolean
  settings: ViewerSettings
  onChange: (partial: Partial<ViewerSettings>) => void
  onUseView: () => void
  onGoToStart: () => void
  onReset: () => void
  onClose: () => void
  /** False when this GPU cannot multisample the splat target. */
  antialiasAvailable?: boolean
}) {
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, onClose])

  if (!open) return null

  return (
    <div
      className="fixed inset-0 z-30 flex items-center justify-center bg-black/60 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="viewer-settings-title"
        data-testid="viewer-settings"
        className="w-full max-w-md rounded-lg bg-[#1a1a1a] p-5 text-white shadow-xl ring-1 ring-white/15"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <h2 id="viewer-settings-title" className="text-lg font-semibold">
          Settings
        </h2>
        <p className="mt-1 text-sm text-white/70">
          Height stays locked while you fly. R returns to the start point.
        </p>
        <div className="mt-4 grid gap-3">
          <NumberField
            label="Height (Y)"
            testId="viewer-settings-height"
            value={settings.height}
            step="0.01"
            onCommit={(height) => onChange({ height })}
          />
          <fieldset className="grid gap-2">
            <legend className="text-xs text-white/70">Start point</legend>
            <div className="grid grid-cols-3 gap-2">
              <NumberField
                label="X"
                testId="viewer-settings-start-x"
                value={settings.startX}
                step="0.01"
                onCommit={(startX) => onChange({ startX })}
              />
              <NumberField
                label="Y"
                testId="viewer-settings-start-y"
                value={settings.startY}
                step="0.01"
                onCommit={(startY) => onChange({ startY })}
              />
              <NumberField
                label="Z"
                testId="viewer-settings-start-z"
                value={settings.startZ}
                step="0.01"
                onCommit={(startZ) => onChange({ startZ })}
              />
            </div>
          </fieldset>
          <div className="grid grid-cols-2 gap-2">
            <NumberField
              label="Look"
              testId="viewer-settings-yaw"
              value={settings.yaw}
              step="1"
              onCommit={(yaw) => onChange({ yaw })}
            />
            <NumberField
              label="Pitch"
              testId="viewer-settings-pitch"
              value={settings.pitch}
              step="1"
              onCommit={(pitch) => onChange({ pitch })}
            />
          </div>
          <NumberField
            label="Speed"
            testId="viewer-settings-speed"
            value={settings.speed}
            step="0.1"
            onCommit={(speed) => onChange({ speed })}
          />
          <NumberField
            label="Field of view"
            testId="viewer-settings-fov"
            value={settings.fov}
            step="1"
            onCommit={(fov) => onChange({ fov })}
          />
          <label className="flex items-center gap-2 text-sm text-white">
            <input
              type="checkbox"
              className="size-4 accent-white"
              data-testid="viewer-settings-antialias"
              checked={antialiasAvailable && settings.antialias}
              disabled={!antialiasAvailable}
              onChange={(event) =>
                onChange({ antialias: event.target.checked })
              }
            />
            Anti-aliasing
          </label>
        </div>
        <div className="mt-5 flex flex-wrap gap-2">
          <button
            type="button"
            className="rounded bg-white/15 px-3 py-1.5 text-sm hover:bg-white/25"
            data-testid="viewer-settings-use-view"
            onClick={onUseView}
          >
            Use current view
          </button>
          <button
            type="button"
            className="rounded bg-white/15 px-3 py-1.5 text-sm hover:bg-white/25"
            data-testid="viewer-settings-go"
            onClick={onGoToStart}
          >
            Go to start
          </button>
          <button
            type="button"
            className="rounded bg-white/15 px-3 py-1.5 text-sm hover:bg-white/25"
            data-testid="viewer-settings-reset"
            onClick={onReset}
          >
            Reset to room
          </button>
          <button
            type="button"
            className="ml-auto rounded px-3 py-1.5 text-sm text-white/80 hover:text-white"
            data-testid="viewer-settings-close"
            onClick={onClose}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  )
}

function NumberField({
  label,
  value,
  step,
  testId,
  onCommit,
}: {
  label: string
  value: number
  step: string
  testId: string
  onCommit: (value: number) => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [text, setText] = useState(() => formatNumber(value))

  useEffect(() => {
    if (inputRef.current === document.activeElement) return
    setText(formatNumber(value))
  }, [value])

  return (
    <label className="grid gap-1 text-xs text-white/70">
      {label}
      <input
        ref={inputRef}
        data-testid={testId}
        className="rounded bg-black/40 px-2 py-1 text-sm text-white ring-1 ring-white/20"
        inputMode="decimal"
        autoComplete="off"
        step={step}
        value={text}
        onChange={(event) => {
          const next = event.target.value
          setText(next)
          const parsed = Number(next)
          if (next.trim() !== '' && Number.isFinite(parsed)) onCommit(parsed)
        }}
      />
    </label>
  )
}

function formatNumber(value: number) {
  return String(Math.round(value * 1000) / 1000)
}
