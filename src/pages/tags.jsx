import React, { useState, useEffect, useRef } from "react"
import _ from "lodash"
import styled from "styled-components"
import SEO from "components/SEO"
import filter from "lodash/filter"

import { graphql, navigate } from "gatsby"
import { localize } from "utils/i18n"

import queryString from "query-string"

import Layout from "components/Layout"
import Title from "components/Title"
import TagList from "components/TagList"
import PostList from "components/PostList"
import VerticleSpace from "components/VerticalSpace"

import { title, description } from "../../gatsby-meta-config"
import pluralize from "utils/pluralize"

const TagListWrapper = styled.div`
  margin-top: 20px;

  @media (max-width: 768px) {
    padding: 0 15px;
  }
`

const TagTitle = styled.p`
  color: ${props => props.theme.colors.secondAccentText};
  display: inline;
`

const TagsPage = ({ data, pageContext }) => {
  const { lang } = pageContext
  const tags = _.sortBy(data.allMarkdownRemark.group, ["totalCount"]).reverse()
  const posts = data.allMarkdownRemark.nodes

  const [selected, setSelected] = useState()
  const [filteredPosts, setFilteredPosts] = useState([])

  const firstItemRef = useRef(null);

  let query = null
  if (typeof document !== "undefined") {
    query = document.location.search
  }

  useEffect(() => {
    if (!selected) {
      setFilteredPosts(posts)
      return
    }

    const filtered = filter(posts, post => post.frontmatter.tags && post.frontmatter.tags.indexOf(selected) !== -1)
    setFilteredPosts(filtered)
  }, [selected, posts])

  useEffect(() => {
    const q = decodeURIComponent(queryString.parse(query)["q"] || "")
    setSelected(q)
  }, [query])

  // useEffect(()=> {
  //   firstItemRef.current?.scrollIntoView({behavior: 'smooth', block: "start"});
  // }, [selected])

  return (
    <Layout>
      <SEO title={title} description={description} path="/tags/" lang={lang} />

      <TagListWrapper>
        {selected ? (
          <Title size="sm">
          {pluralize(filteredPosts.length, "post")} tagged #{selected}
          </Title>

          
          ) : (
          <Title size="sm">
            {pluralize(tags.length, "tag")}
          </Title>
        )}

        <TagList
          count
          tagList={tags}
          selected={selected}
          onClick={tag => {
            console.log(tag, selected)
            if (tag === selected) {
              navigate(localize("/tags/", lang))
              alert("zz")
            } else {
              setSelected(tag)
              navigate(`${localize("/tags/", lang)}?q=${tag.fieldValue}`)
            }
          }}
        />
      </TagListWrapper>

      <VerticleSpace size={32} ref={firstItemRef}/>

      <PostList postList={filteredPosts} />
    </Layout>
  )
}

export default TagsPage

export const pageQuery = graphql`
  query TagsPage($lang: String) {
    site {
      siteMetadata {
        title
      }
    }
    allMarkdownRemark(
    sort: { fields: [frontmatter___date], order: DESC }
    filter: {
      frontmatter: { publish: { eq: true } }
      fields: { lang: { eq: $lang } }
    }
    ) {
      group(field: frontmatter___tags) {
        fieldValue
        totalCount
      }
      nodes {
        excerpt(pruneLength: 150, truncate: true)
        fields {
          slug
        }
        frontmatter {
          date(formatString: "MMMM DD, YYYY")
          updated(formatString: "MMM DD, YYYY")
          title
          tags
        }
      }
    }
  }
`