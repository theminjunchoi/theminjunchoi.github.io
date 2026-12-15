import React from "react"
import { siteUrl } from "./gatsby-meta-config"

const canonicalFor = pathname => {
  if (pathname.startsWith("/404")) return null
  let path = pathname.endsWith("/") ? pathname : `${pathname}/`
  try {
    path = encodeURI(decodeURI(path))
  } catch (e) {}
  return `${siteUrl.replace(/\/$/, "")}${path}`
}

export const onRenderBody = ({ pathname, setHeadComponents, setHtmlAttributes }) => {
  setHtmlAttributes({ lang: /^\/en(\/|$)/.test(pathname) ? "en" : "ko" })
  const canonical = canonicalFor(pathname)
  setHeadComponents([
    canonical && <link key="canonical" rel="canonical" href={canonical} />,
    <link
      key="gf-preconnect-1"
      rel="preconnect"
      href="https://fonts.googleapis.com"
    />,
    <link
      key="gf-preconnect-2"
      rel="preconnect"
      href="https://fonts.gstatic.com"
      crossOrigin="true"
    />,
    <link
      key="gf-css"
      rel="stylesheet"
      href="https://fonts.googleapis.com/css2?family=Inter+Tight:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600&display=swap"
    />,
  ].filter(Boolean))
}
