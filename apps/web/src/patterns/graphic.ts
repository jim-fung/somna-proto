import type { Html } from "effect/ui/html"

declare const SOMNA_RELEASE_TOKEN: string
export const release = SOMNA_RELEASE_TOKEN

const TREND_W = 320
const TREND_H = 110
const TREND_BASE = 86
const TREND_TOP = 10
const TREND_MARGIN = 8

const at = (value: number): string => (Math.round(value * 10) / 10).toString()

/** Pure drawing code. The optional module receives counts and labels only. */
export function drawTimeline<M>(h: Html.H<M>, data: {
  readonly current: ReadonlyArray<number>
  readonly previous: ReadonlyArray<number>
  readonly first: string
  readonly last: string
}) {
  const { current, previous, first, last } = data
  const compare = previous.length > 0
  const tallest = Math.max(1, ...current, ...(compare ? previous : []))
  const slot = (TREND_W - TREND_MARGIN * 2) / Math.max(current.length, 1)
  const barWidth = Math.max(2, slot * (compare ? 0.36 : 0.7))
  const bar = (index: number, count: number, cls: string, offset: number) =>
    h.rect
      .class(cls)
      .attrs({
        x: at(TREND_MARGIN + index * slot + offset),
        y: at(TREND_BASE - (count / tallest) * (TREND_BASE - TREND_TOP)),
        width: at(barWidth),
        height: at((count / tallest) * (TREND_BASE - TREND_TOP)),
        rx: "1.5"
      })
  return h.svg
    .class("pattern-trend")
    .attr("aria-hidden", "true")
    .attrs({ viewBox: `0 0 ${TREND_W} ${TREND_H}` })
    .children(
      compare && previous.map((count, index) => bar(index, count, "pattern-trend-prev", 0)),
      current.map((count, index) => bar(index, count, "pattern-trend-now", compare ? barWidth : 0)),
      h.line.class("pattern-trend-axis").attrs({ x1: String(TREND_MARGIN), y1: String(TREND_BASE), x2: String(TREND_W - TREND_MARGIN), y2: String(TREND_BASE) }),
      h.svgText.class("pattern-trend-label").attrs({ x: String(TREND_MARGIN), y: "102" }).children(first),
      h.svgText.class("pattern-trend-label").attrs({ x: String(TREND_W - TREND_MARGIN), y: "102", "text-anchor": "end" }).children(last)
    )
}
