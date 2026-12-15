import React from "react"
import styled from "styled-components"
import { Link } from "gatsby"
import { chipHoverSubtle } from "assets/theme/mixins"
import { localize, useLang } from "utils/i18n"

const TagListWrapper = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
`

const TagBadge = styled.span`
  display: inline-block;
  padding: 4px 10px;
  border-radius: ${props => props.theme.radius.sm};
  font-size: ${props => props.theme.font.sm};
  font-weight: 500;
  letter-spacing: 0.1px;
  background-color: ${props => props.theme.colors.accentBg};
  color: ${props => props.theme.colors.accent};
  ${chipHoverSubtle}
`

const SelectedTagBadge = styled(TagBadge)`
  background-color: ${props => props.theme.colors.selectedTagBackground};
  color: ${props => props.theme.colors.selectedTagText};
`

const spaceToDash = text => text.replace(/\s+/g, "-")

const TagList = ({ tagList, count, selected }) => {
  const postsPath = localize("/posts/", useLang())
  if (!tagList) return null

  if (!count) {
    return (
      <TagListWrapper>
        {tagList.map((tag, i) => (
          <Link key={JSON.stringify({ tag, i })} to={`${postsPath}?q=${encodeURIComponent(tag)}`} style={{ textDecoration: "none" }}>
            <TagBadge>{spaceToDash(tag)}</TagBadge>
          </Link>
        ))}
      </TagListWrapper>
    )
  }

  return (
    <TagListWrapper>
      {tagList.map((tag, i) => (
        <Link
          key={JSON.stringify({ tag, i })}
          to={
            selected === tag.fieldValue
              ? postsPath
              : `${postsPath}?q=${encodeURIComponent(tag.fieldValue)}`
          }
          style={{ textDecoration: "none" }}
        >
          {tag.fieldValue === selected ? (
            <SelectedTagBadge>
              {spaceToDash(tag.fieldValue)} ({tag.totalCount})
            </SelectedTagBadge>
          ) : (
            <TagBadge>
              {spaceToDash(tag.fieldValue)} ({tag.totalCount})
            </TagBadge>
          )}
        </Link>
      ))}
    </TagListWrapper>
  )
}

export default TagList
