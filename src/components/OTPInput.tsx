'use client'

import { useRef, KeyboardEvent, ClipboardEvent, ChangeEvent } from 'react'

interface OTPInputProps {
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  autoFocus?: boolean
}

export function OTPInput({ value, onChange, disabled = false, autoFocus = false }: OTPInputProps) {
  const inputRefs = useRef<(HTMLInputElement | null)[]>([])

  // Represent 6 fixed slots so editing/deleting a middle digit never shifts subsequent digits left
  const slots = Array.from({ length: 6 }, (_, i) => {
    const ch = value[i]
    return ch && /^\d$/.test(ch) ? ch : ''
  })

  const emitSlots = (next: string[]) => {
    // Keep trailing spaces trimmed, preserve internal blanks via space only while editing, or compact when complete
    const trimmedRight = next.map((c) => c || ' ').join('').replace(/\s+$/, '')
    onChange(trimmedRight)
  }

  const handleChange = (index: number, e: ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value.replace(/\D/g, '')

    // Handle multi-digit autofill (iOS/Android SMS/email OTP autofill)
    if (raw.length >= 6) {
      onChange(raw.slice(0, 6))
      inputRefs.current[5]?.focus()
      return
    }

    const digit = raw.slice(-1)
    const next = [...slots]
    next[index] = digit
    emitSlots(next)

    if (digit && index < 5) {
      inputRefs.current[index + 1]?.focus()
    }
  }

  const handleKeyDown = (index: number, e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace') {
      e.preventDefault()
      const next = [...slots]
      if (next[index]) {
        next[index] = ''
        emitSlots(next)
      } else if (index > 0) {
        next[index - 1] = ''
        emitSlots(next)
        inputRefs.current[index - 1]?.focus()
      }
      return
    }

    if (e.key === 'ArrowLeft' && index > 0) {
      e.preventDefault()
      inputRefs.current[index - 1]?.focus()
    }
    if (e.key === 'ArrowRight' && index < 5) {
      e.preventDefault()
      inputRefs.current[index + 1]?.focus()
    }
  }

  const handlePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    e.preventDefault()
    const digitsOnly = e.clipboardData.getData('text').replace(/[\s-]/g, '').trim()

    if (/^\d{6}$/.test(digitsOnly)) {
      onChange(digitsOnly)
      inputRefs.current[5]?.focus()
    }
  }

  const handleFocus = (index: number) => {
    inputRefs.current[index]?.select()
  }

  return (
    <div className="flex gap-2 justify-center">
      {[0, 1, 2, 3, 4, 5].map((index) => (
        <input
          key={index}
          ref={(el) => { inputRefs.current[index] = el }}
          type="text"
          inputMode="numeric"
          autoComplete={index === 0 ? 'one-time-code' : 'off'}
          maxLength={index === 0 ? 6 : 1}
          value={slots[index]}
          onChange={(e) => handleChange(index, e)}
          onKeyDown={(e) => handleKeyDown(index, e)}
          onPaste={handlePaste}
          onFocus={() => handleFocus(index)}
          disabled={disabled}
          autoFocus={autoFocus && index === 0}
          className="w-12 h-14 text-center text-2xl font-mono font-bold border border-border rounded-md bg-card text-foreground focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent disabled:opacity-50 disabled:cursor-not-allowed"
          aria-label={`Digit ${index + 1}`}
        />
      ))}
    </div>
  )
}
