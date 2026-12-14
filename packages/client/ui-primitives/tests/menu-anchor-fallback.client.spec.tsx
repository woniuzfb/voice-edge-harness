// @vitest-environment jsdom
/** Engine-independent geometry fallback for portal menus without native CSS anchor support or inside scrollable ancestors. */
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Menu } from '../src/Menu.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.documentElement.style.removeProperty('--dsh-frame-overlay-top')
})

function rectOf(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  }
}

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width })
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: height })
}

describe('Menu anchor geometry fallback', () => {
  it('positions align="end" side="bottom" when CSS anchor positioning is unsupported and keeps positionAnchor cleared across rerenders', () => {
    setViewport(1280, 800)
    vi.stubGlobal('CSS', { supports: () => false })
    const anchorRect = rectOf(700, 300, 120, 32)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'menu') return rectOf(0, 0, 180, 96)
      if (this.querySelector('button')?.textContent === 'Trigger') return anchorRect
      return rectOf(0, 0, 0, 0)
    })

    const view = render(
      <Menu
        open
        portal
        align="end"
        side="bottom"
        anchor={<button type="button">Trigger</button>}
        items={[{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]}
        selectedId="a"
        onClose={vi.fn()}
      />,
    )

    const menu = screen.getByRole('menu')
    expect(menu.hasAttribute('data-anchor-fallback')).toBe(true)
    expect(menu.style.positionAnchor).toBe('')
    // Right edge aligned: 700 + 120 - 180 = 640; below with 4px gap: 300 + 32 + 4 = 336
    expect(menu.style.left).toBe('640px')
    expect(menu.style.top).toBe('336px')
    expect(menu.style.maxHeight).toBe('452px') // 800 - 336 - 12

    // Rerendering must not write inline positionAnchor back through MenuSurface.
    view.rerender(
      <Menu
        open
        portal
        align="end"
        side="bottom"
        anchor={<button type="button">Trigger</button>}
        items={[{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' }]}
        selectedId="b"
        onClose={vi.fn()}
      />,
    )
    expect(menu.hasAttribute('data-anchor-fallback')).toBe(true)
    expect(menu.style.positionAnchor).toBe('')
    expect(menu.style.left).toBe('640px')
    expect(menu.style.top).toBe('336px')
  })

  it('activates fallback inside a scrollable ancestor with non-zero layout size and repositions on ancestor scroll while ignoring internal viewport scroll', () => {
    setViewport(1000, 600)
    vi.stubGlobal('CSS', { supports: () => true })
    let currentAnchorRect = rectOf(600, 420, 100, 32)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'menu') return rectOf(0, 0, 160, 100)
      if (this.tagName === 'SPAN' && this.querySelector('button')?.textContent === 'Busy') return currentAnchorRect
      return rectOf(0, 0, 0, 0)
    })

    const view = render(
      <div data-testid="scroller" style={{ overflowY: 'auto' }}>
        <Menu
          open={false}
          portal
          align="end"
          side="bottom"
          anchor={<button type="button">Busy</button>}
          items={[{ id: 'queue', label: 'Queue' }, { id: 'steer', label: 'Steer' }]}
          onClose={vi.fn()}
        />
      </div>,
    )

    const scroller = view.getByTestId('scroller')
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 500 })

    // Open after the scroller has non-zero geometry.
    view.rerender(
      <div data-testid="scroller" style={{ overflowY: 'auto' }}>
        <Menu
          open
          portal
          align="end"
          side="bottom"
          anchor={<button type="button">Busy</button>}
          items={[{ id: 'queue', label: 'Queue' }, { id: 'steer', label: 'Steer' }]}
          onClose={vi.fn()}
        />
      </div>,
    )

    const menu = screen.getByRole('menu')
    expect(menu.hasAttribute('data-anchor-fallback')).toBe(true)
    expect(menu.style.positionAnchor).toBe('')
    // 600 + 100 - 160 = 540, 420 + 32 + 4 = 456 (fits: 456 + 100 = 556 <= 588)
    expect(menu.style.left).toBe('540px')
    expect(menu.style.top).toBe('456px')

    // Internal viewport scroll must be ignored (no redundant repositioning).
    const viewport = menu.querySelector<HTMLElement>('[role="presentation"]')!
    currentAnchorRect = rectOf(600, 300, 100, 32)
    fireEvent.scroll(viewport)
    expect(menu.style.top).toBe('456px')

    // Ancestor scroll repositions the menu.
    fireEvent.scroll(scroller)
    expect(menu.style.top).toBe('336px')
  })

  it('does not trigger fallback for overflow: hidden or clip ancestors when native CSS anchor is supported', () => {
    setViewport(1280, 800)
    vi.stubGlobal('CSS', { supports: () => true })
    const readRect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')

    const renderTree = (open: boolean) => (
      <div style={{ overflowY: 'hidden', overflowX: 'clip' }}>
        <Menu
          open={open}
          portal
          align="end"
          anchor={<button type="button">Hidden</button>}
          items={[{ id: 'a', label: 'A' }]}
          onClose={vi.fn()}
        />
      </div>
    )
    const view = render(renderTree(false))
    const wrapper = view.container.firstElementChild as HTMLElement
    Object.defineProperty(wrapper, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(wrapper, 'clientWidth', { configurable: true, value: 400 })
    view.rerender(renderTree(true))

    const menu = screen.getByRole('menu')
    expect(menu.hasAttribute('data-anchor-fallback')).toBe(false)
    expect(menu.style.positionAnchor).not.toBe('')
    expect(readRect).not.toHaveBeenCalled()
  })

  it('flips side="bottom" to above when below does not fit and side="top" to below when above does not fit', () => {
    setViewport(800, 500)
    document.documentElement.style.setProperty('--dsh-frame-overlay-top', '48px')
    vi.stubGlobal('CSS', { supports: () => false })

    // Bottom near viewport edge: below space = 500 - 442 - 12 = 46 < 120; above space = 410 - 48 - 4 = 358 >= 120 -> flips above.
    const bottomAnchorRect = rectOf(500, 410, 100, 32)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'menu') return rectOf(0, 0, 160, 120)
      if (this.tagName === 'SPAN' && this.querySelector('button')?.textContent === 'Bottom') return bottomAnchorRect
      return rectOf(0, 0, 0, 0)
    })

    const view = render(
      <Menu
        open
        portal
        align="end"
        side="bottom"
        anchor={<button type="button">Bottom</button>}
        items={[{ id: 'a', label: 'A' }]}
        onClose={vi.fn()}
      />,
    )
    let menu = screen.getByRole('menu')
    // Flipped above: 410 - 4 - 120 = 286; right aligned: 500 + 100 - 160 = 440
    expect(menu.style.top).toBe('286px')
    expect(menu.style.left).toBe('440px')

    // Top near frame overlay clearance: above space = 70 - 48 - 4 = 18 < 120; below space = 500 - 102 - 4 - 12 = 382 >= 120 -> flips below.
    const topAnchorRect = rectOf(100, 70, 100, 32)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'menu') return rectOf(0, 0, 160, 120)
      if (this.tagName === 'SPAN' && this.querySelector('button')?.textContent === 'Top') return topAnchorRect
      return rectOf(0, 0, 0, 0)
    })

    view.rerender(
      <Menu
        open
        portal
        align="start"
        side="top"
        anchor={<button type="button">Top</button>}
        items={[{ id: 'a', label: 'A' }]}
        onClose={vi.fn()}
      />,
    )
    menu = screen.getByRole('menu')
    // Flipped below: 70 + 32 + 4 = 106; start aligned: 100
    expect(menu.style.top).toBe('106px')
    expect(menu.style.left).toBe('100px')
  })

  it('positions side="right" and flips to left when right does not fit', () => {
    setViewport(600, 400)
    vi.stubGlobal('CSS', { supports: () => false })

    // Fits on right: 100 + 40 + 4 = 144, 144 + 160 = 304 <= 588
    let currentAnchorRect = rectOf(100, 120, 40, 28)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'menu') return rectOf(0, 0, 160, 100)
      if (this.tagName === 'SPAN' && this.querySelector('button')?.textContent === 'Side') return currentAnchorRect
      return rectOf(0, 0, 0, 0)
    })

    const view = render(
      <Menu
        open
        portal
        side="right"
        anchor={<button type="button">Side</button>}
        items={[{ id: 'a', label: 'A' }]}
        onClose={vi.fn()}
      />,
    )
    const menu = screen.getByRole('menu')
    expect(menu.style.left).toBe('144px')
    expect(menu.style.top).toBe('120px')

    // Near right edge: 540 + 24 + 4 = 568, 568 + 160 > 588 -> flips left: 540 - 4 - 160 = 376
    currentAnchorRect = rectOf(540, 100, 24, 28)
    fireEvent(window, new Event('resize'))
    expect(menu.style.left).toBe('376px')
    expect(menu.style.top).toBe('100px')
    view.unmount()
  })

  it('applies minWidthFromAnchor and maxHeight before measuring final position', () => {
    setViewport(400, 300)
    vi.stubGlobal('CSS', { supports: () => false })

    const anchorElRef: { current: HTMLElement | null } = { current: null }
    function Fixture() {
      const [open, setOpen] = useState(true)
      return (
        <div>
          <button
            ref={(el) => { anchorElRef.current = el }}
            type="button"
            onClick={() => { setOpen(value => !value) }}
          >
            Wide
          </button>
          <Menu
            open={open}
            portal
            align="end"
            minWidthFromAnchor
            anchor={null}
            anchorRef={anchorElRef}
            items={[{ id: 'a', label: 'A' }]}
            onClose={() => { setOpen(false) }}
          />
        </div>
      )
    }

    // Anchor is 260px wide at left=120, top=40, height=30 -> right=380.
    // Natural menu width is 140px, natural height is 400px.
    // minWidth = min(260, 400 - 24) = 260px.
    // Available below = 300 - (40 + 30 + 4) - 12 = 214px -> maxHeight = 214px.
    // Because minWidth is applied BEFORE measuring, measured width is 260px, so align="end" left = 380 - 260 = 120px.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === anchorElRef.current) return rectOf(120, 40, 260, 30)
      if (this.getAttribute('role') === 'menu') {
        const minW = Number.parseFloat(this.style.minWidth || '0')
        const maxH = Number.parseFloat(this.style.maxHeight || '0')
        const w = Math.max(140, Number.isFinite(minW) ? minW : 0)
        const h = Number.isFinite(maxH) && maxH > 0 ? Math.min(400, maxH) : 400
        return rectOf(0, 0, w, h)
      }
      return rectOf(0, 0, 0, 0)
    })

    render(<Fixture />)
    const menu = screen.getByRole('menu')
    expect(menu.style.minWidth).toBe('260px')
    expect(menu.style.maxHeight).toBe('214px')
    expect(menu.style.left).toBe('120px')
    expect(menu.style.top).toBe('74px')

    // Closing removes menu cleanly without errors.
    act(() => { fireEvent.keyDown(document, { key: 'Escape' }) })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('caps maxHeight to availWindow when the anchor scrolls above or below the viewport', () => {
    setViewport(800, 500)
    document.documentElement.style.setProperty('--dsh-frame-overlay-top', '48px')
    vi.stubGlobal('CSS', { supports: () => false })
    // availWindow = 500 - 48 - 12 = 440
    let currentAnchorRect = rectOf(500, -120, 100, 32)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'menu') {
        const maxH = Number.parseFloat(this.style.maxHeight || '0')
        const h = Number.isFinite(maxH) && maxH > 0 ? Math.min(600, maxH) : 600
        return rectOf(0, 0, 160, h)
      }
      if (this.tagName === 'SPAN' && this.querySelector('button')?.textContent === 'Scrolled') return currentAnchorRect
      return rectOf(0, 0, 0, 0)
    })

    const view = render(
      <Menu
        open
        portal
        align="end"
        side="bottom"
        anchor={<button type="button">Scrolled</button>}
        items={[{ id: 'a', label: 'A' }]}
        onClose={vi.fn()}
      />,
    )
    const menu = screen.getByRole('menu')
    // Trigger scrolled above viewport: unclamped availBelow would be 500 - (-84) - 12 = 572 > 440.
    expect(Number.parseFloat(menu.style.maxHeight)).toBeLessThanOrEqual(440)
    expect(menu.style.maxHeight).toBe('440px')
    expect(menu.style.top).toBe('48px')

    // Trigger scrolled below viewport: unclamped availAbove would be (620 - 4) - 48 = 568 > 440.
    currentAnchorRect = rectOf(500, 620, 100, 32)
    fireEvent(window, new Event('resize'))
    expect(Number.parseFloat(menu.style.maxHeight)).toBeLessThanOrEqual(440)
    expect(menu.style.maxHeight).toBe('440px')
    expect(menu.style.top).toBe('48px')
    view.unmount()
  })

  it('does not re-read window.getComputedStyle on unrelated rerenders while staying open', () => {
    setViewport(1280, 800)
    vi.stubGlobal('CSS', { supports: () => true })
    const getComputedStyleSpy = vi.spyOn(window, 'getComputedStyle')

    const view = render(
      <div>
        <Menu
          open
          portal
          align="end"
          side="bottom"
          anchor={<button type="button">Stable</button>}
          items={[{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]}
          selectedId="a"
          onClose={vi.fn()}
        />
      </div>,
    )

    const callsAfterOpen = getComputedStyleSpy.mock.calls.length
    expect(callsAfterOpen).toBeGreaterThan(0)

    view.rerender(
      <div>
        <Menu
          open
          portal
          align="end"
          side="bottom"
          anchor={<button type="button">Stable</button>}
          items={[{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' }]}
          selectedId="b"
          onClose={vi.fn()}
        />
      </div>,
    )
    view.rerender(
      <div>
        <Menu
          open
          portal
          align="end"
          side="bottom"
          anchor={<button type="button">Stable</button>}
          items={[{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' }]}
          selectedId="c"
          onClose={vi.fn()}
        />
      </div>,
    )

    expect(getComputedStyleSpy.mock.calls.length).toBe(callsAfterOpen)
  })
})
