import type { Html } from "effect/ui/html"
import type { IconNode } from "lucide"

/**
 * A Lucide icon drawn with `h`'s SVG builders. Decorative by default: an
 * icon that carries meaning on its own takes a `label`, which names it and
 * leaves it in the accessible tree.
 */
export const Icon = <M>(
  h: Html.H<M>,
  node: IconNode,
  options?: {
    readonly label?: string | undefined
    readonly class?: string | undefined
  }
) =>
  h.svg
    .class("icon", options?.class)
    .attrs({
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.75",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": options?.label === undefined ? "true" : undefined,
      role: options?.label === undefined ? undefined : "img"
    })
    .attr("aria-label", options?.label)
    .children(node.map(([tag, attrs]) => shape(h, tag, attrs)))

const strings = (attrs: Record<string, string | number | undefined>): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(attrs)) {
    if (value !== undefined) out[name] = String(value)
  }
  return out
}

const shape = <M>(h: Html.H<M>, tag: string, attrs: Record<string, string | number | undefined>): Html.SvgElement<M> => {
  const a = strings(attrs)
  switch (tag) {
    case "path":
      return h.path.attrs(a) as Html.SvgElement<M>
    case "circle":
      return h.circle.attrs(a) as Html.SvgElement<M>
    case "ellipse":
      return h.ellipse.attrs(a) as Html.SvgElement<M>
    case "rect":
      return h.rect.attrs(a) as Html.SvgElement<M>
    case "line":
      return h.line.attrs(a) as Html.SvgElement<M>
    case "polyline":
      return h.polyline.attrs(a) as Html.SvgElement<M>
    case "polygon":
      return h.polygon.attrs(a) as Html.SvgElement<M>
    default:
      return h.g.attrs(a) as Html.SvgElement<M>
  }
}
