import React from "react"
import { Helmet } from "react-helmet"
import { siteUrl } from "../../../gatsby-meta-config"
import { localize } from "utils/i18n"

const origin = siteUrl.replace(/\/$/, "")
const absolute = path => `${origin}${encodeURI(decodeURI(path))}`

// `path` is a page that exists in both languages; posts pass `url` and `alternates` instead.
const SEO = ({ title, description, url, lang = "ko", path, alternates }) => {
  const self = path ? absolute(localize(path, lang)) : url
  const links = path ? { ko: path, en: localize(path, "en") } : alternates

  return (
    <Helmet>
      <html lang={lang} />
      <title>{title}</title>
      <meta property="og:url" content={self} />
      <meta property="og:title" content={title} />
      <meta property="og:locale" content={lang === "en" ? "en_US" : "ko_KR"} />
      <meta property="og:image" content={`${siteUrl}/og-image.png`} />
      {description && <meta name="description" content={description} />}
      {description && <meta property="og:description" content={description} />}
      {links &&
        Object.entries(links).map(([hreflang, href]) => (
          <link key={hreflang} rel="alternate" hrefLang={hreflang} href={absolute(href)} />
        ))}
      {links && links.ko && (
        <link rel="alternate" hrefLang="x-default" href={absolute(links.ko)} />
      )}
    </Helmet>
  )
}

export default SEO
