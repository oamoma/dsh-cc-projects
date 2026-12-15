import { IconLayersOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'

/** Glyph of the sidebar's Projects entry, at the size the sidebar asks for; the sidebar owns the label. */
export function ProjectsIcon({ size }: { readonly size?: number }) {
  return <IconLayersOutlineRegular size={size} />
}
