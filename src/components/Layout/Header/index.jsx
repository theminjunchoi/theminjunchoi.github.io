import React, { useEffect, useState } from "react"
import styled, { useTheme } from "styled-components"
import { Link, navigate } from "gatsby"
import { useLocation } from "@reach/router"
import { FaSun, FaMoon } from "react-icons/fa"
import { chipHover } from "assets/theme/mixins"
import { langOf, localize, stripLang } from "utils/i18n"

const HeaderWrapper = styled.header`
  display: block;
  position: fixed;
  top: ${props => (props.isHidden ? -64 : 0)}px;
  left: 0;
  right: 0;
  height: 60px;
  background-color: ${props => props.theme.colors.headerBackground};
  box-shadow: ${props => props.theme.shadow.hairline}
    ${props => props.theme.colors.divider};
  backdrop-filter: blur(8px);
  opacity: ${props => (props.isHidden ? 0 : 1)};
  transition: top ${props => props.theme.transition.slow},
    opacity ${props => props.theme.transition.slow};
  z-index: 999;
`

const Inner = styled.div`
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  height: 100%;
  max-width: ${props => props.theme.layout.maxWidth};
  margin: 0 auto;
  padding: 0 ${props => props.theme.space[8]};

  @media (max-width: ${props => props.theme.bp.md}) {
    padding: 0 ${props => props.theme.space[5]};
  }

  @media (max-width: ${props => props.theme.bp.xs}) {
    padding: 0 14px;
  }
`

const BlogTitle = styled.span`
  font-family: 'Noto Sans KR', sans-serif;
  font-weight: 700;
  font-size: ${props => props.theme.font.body};
  letter-spacing: -0.02em;
  color: ${props => props.theme.colors.text};
  justify-self: start;
  white-space: nowrap;

  & > a {
    text-decoration: none;
    color: inherit;
  }

  & .short {
    display: none;
  }

  @media (max-width: 359px) {
    & .full {
      display: none;
    }

    & .short {
      display: inline;
    }
  }
`

const NavLinks = styled.nav`
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
`

const NavLink = styled.span`
  padding: 6px 12px;
  border-radius: ${props => props.theme.radius.md};
  font-size: ${props => props.theme.font.md};
  font-weight: ${props => (props.active ? "600" : "500")};
  color: ${props =>
    props.active
      ? props.theme.colors.accentText
      : props.theme.colors.tertiaryText};
  background-color: ${props =>
    props.active ? props.theme.colors.accentBg : "transparent"};
  cursor: pointer;
  ${chipHover}

  @media (max-width: ${props => props.theme.bp.xs}) {
    padding: 6px 6px;
    font-size: ${props => props.theme.font.sm};
  }
`

const Actions = styled.div`
  justify-self: end;
  display: flex;
  align-items: center;
  gap: 8px;

  @media (max-width: ${props => props.theme.bp.xs}) {
    gap: 2px;
    margin-left: 6px;
  }
`

const SLIDE_MS = 180
const LANG_LABELS = { ko: "KO", en: "EN" }
const SWITCH_HINT = { ko: "한국어로 읽기", en: "Read in English" }
const CURRENT_HINT = { ko: "한국어로 보는 중", en: "Reading in English" }

const reducedMotion = () =>
  typeof window !== "undefined" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches

const isDark = props => props.theme.name === "dark"

// Shared look for both header controls: soft track with a hairline ring.
const controlSurface = props => `
  height: 32px;
  border-radius: ${props.theme.radius.pill};
  background-color: ${props.theme.colors.background};
  box-shadow: inset 0 0 0 1px ${
    isDark(props) ? "rgba(255, 255, 255, 0.08)" : props.theme.colors.divider
  };
`

const pressable = `
  transition: transform 0.12s ease, background-color 0.18s, color 0.18s;

  &:active {
    transform: scale(0.96);
  }

  @media (prefers-reduced-motion: reduce) {
    &:active {
      transform: none;
    }
  }
`

const IconButton = styled.button`
  ${controlSurface}
  position: relative;
  width: 32px;
  padding: 0;
  border: none;
  cursor: pointer;
  ${pressable}

  &:hover {
    background-color: ${props =>
      isDark(props) ? "#363636" : props.theme.colors.divider};
  }

  &:focus-visible {
    outline: 2px solid ${props => props.theme.colors.activatedBorder};
    outline-offset: 2px;
  }

  & svg {
    position: absolute;
    top: 50%;
    left: 50%;
    width: 14px;
    height: 14px;
    margin: -7px 0 0 -7px;
    transition: opacity 0.25s ease, transform 0.35s cubic-bezier(0.2, 0.7, 0.2, 1);
  }

  & svg path {
    fill: ${props => props.theme.colors.icon};
    transition: fill 0.2s;
  }

  &:hover svg path {
    fill: ${props => props.theme.colors.text};
  }

  & svg[data-shown="false"] {
    opacity: 0;
    transform: rotate(-90deg) scale(0.6);
  }

  @media (prefers-reduced-motion: reduce) {
    & svg {
      transition: none;
    }
  }
`

const LangSwitch = styled.nav`
  ${controlSurface}
  position: relative;
  display: grid;
  grid-template-columns: 1fr 1fr;
  padding: 3px;

  &::before {
    content: "";
    position: absolute;
    top: 3px;
    bottom: 3px;
    left: 3px;
    width: calc(50% - 3px);
    border-radius: ${props => props.theme.radius.pill};
    background-color: ${props => (isDark(props) ? "#424242" : "#ffffff")};
    box-shadow: 0 1px 2px
        ${props => (isDark(props) ? "rgba(0, 0, 0, 0.4)" : "rgba(0, 0, 0, 0.08)")},
      0 0 0 1px
        ${props =>
          isDark(props) ? "rgba(255, 255, 255, 0.1)" : "rgba(0, 0, 0, 0.06)"};
    transform: translateX(${props => (props.$lang === "en" ? "100%" : "0")});
    transition: transform ${SLIDE_MS}ms cubic-bezier(0.2, 0.7, 0.2, 1);
  }

  @media (prefers-reduced-motion: reduce) {
    &::before {
      transition: none;
    }
  }
`

const LangOption = styled(Link)`
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 34px;
  padding: 0 8px;
  border-radius: ${props => props.theme.radius.pill};
  font-family: "JetBrains Mono", ui-monospace, monospace;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-decoration: none;
  color: ${props =>
    props.$active ? props.theme.colors.text : props.theme.colors.tertiaryText};
  cursor: ${props => (props.$active ? "default" : "pointer")};
  ${pressable}

  &:hover {
    color: ${props => props.theme.colors.text};
    background-color: ${props =>
      props.$active
        ? "transparent"
        : isDark(props)
        ? "rgba(255, 255, 255, 0.05)"
        : "rgba(0, 0, 0, 0.04)"};
  }

  ${props => props.$active && "&:active { transform: none; }"}

  &:focus-visible {
    outline: 2px solid ${props => props.theme.colors.activatedBorder};
    outline-offset: 1px;
  }

  @media (max-width: ${props => props.theme.bp.xs}) {
    min-width: 26px;
    padding: 0 5px;
    font-size: 10px;
  }
`

const Header = ({ toggleTheme, alternatePath }) => {
  const theme = useTheme()
  const location = useLocation()
  const [scrollY, setScrollY] = useState(0)
  const [hidden, setHidden] = useState(false)

  const lang = langOf(location.pathname)
  const basePath = stripLang(location.pathname)
  const otherPath =
    alternatePath || localize(basePath, lang === "en" ? "ko" : "en")
  const hrefFor = target => (target === lang ? location.pathname : otherPath)

  const [shownLang, setShownLang] = useState(lang)
  useEffect(() => setShownLang(lang), [lang])

  // Let the thumb slide before leaving the page; modified clicks keep browser defaults.
  const switchTo = (e, target) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    e.preventDefault()
    if (target === lang) return
    setShownLang(target)
    const go = () => navigate(otherPath)
    if (reducedMotion()) go()
    else setTimeout(go, SLIDE_MS)
  }

  const isActive = path => {
    if (path === "/") return basePath === "/"
    return basePath.startsWith(path)
  }

  const detectScrollDirection = () => {
    if (scrollY >= window.scrollY) {
      setHidden(false)
    } else if (scrollY < window.scrollY && 400 <= window.scrollY) {
      setHidden(true)
    }
    setScrollY(window.scrollY)
  }

  useEffect(() => {
    window.addEventListener("scroll", detectScrollDirection)
    return () => window.removeEventListener("scroll", detectScrollDirection)
  }, [scrollY])

  useEffect(() => {
    setScrollY(window.scrollY)
  }, [])

  return (
    <HeaderWrapper isHidden={hidden}>
      <Inner>
        <BlogTitle>
          <Link to={localize("/", lang)} aria-label="Minjun Choi">
            <span className="full">Minjun Choi</span>
            <span className="short">MJ</span>
          </Link>
        </BlogTitle>

        <NavLinks>
          <Link to={localize("/posts/", lang)} style={{ textDecoration: "none" }}>
            <NavLink active={isActive("/posts")}>Posts</NavLink>
          </Link>
          <Link to={localize("/series/", lang)} style={{ textDecoration: "none" }}>
            <NavLink active={isActive("/series")}>Series</NavLink>
          </Link>
          <a href="https://minjunchoi.dev" style={{ textDecoration: "none" }}>
            <NavLink>About</NavLink>
          </a>
        </NavLinks>

        <Actions>
          <LangSwitch aria-label={lang === "en" ? "Language" : "언어"} $lang={shownLang}>
            {["ko", "en"].map(target => (
              <LangOption
                key={target}
                to={hrefFor(target)}
                hrefLang={target}
                lang={target}
                title={target === lang ? CURRENT_HINT[target] : SWITCH_HINT[target]}
                aria-current={target === lang ? "true" : undefined}
                $active={target === shownLang}
                onClick={e => switchTo(e, target)}
              >
                {LANG_LABELS[target]}
              </LangOption>
            ))}
          </LangSwitch>
          <IconButton
            onClick={toggleTheme}
            aria-label={lang === "en" ? "Toggle dark mode" : "다크 모드 전환"}
          >
            <FaSun aria-hidden="true" data-shown={theme.name === "dark"} />
            <FaMoon aria-hidden="true" data-shown={theme.name !== "dark"} />
          </IconButton>
        </Actions>
      </Inner>
    </HeaderWrapper>
  )
}

export default Header
