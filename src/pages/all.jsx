import React from "react"
import _ from "lodash"
import { graphql } from "gatsby"
import styled from "styled-components"

import Layout from "components/Layout"
import SEO from "components/SEO"
import PostList from "components/PostList"
import VerticalSpace from "components/VerticalSpace"

import { title, description } from "../../gatsby-meta-config"
import pluralize from "utils/pluralize"

const PostsCount = styled.p`
    margin-bottom: 25.6px;
    line-height: 1.2;
    font-size: 18px;
    font-weight: 700;
    color: ${props => props.theme.colors.secondAccentText};

    @media (max-width: 768px) {
        padding: 0 15px;
    }
`


const AllPage = ({ data, pageContext }) => {
  const { lang } = pageContext
  const posts = data.allMarkdownRemark.nodes

  if (posts.length === 0) {
    return (
      <p>
        No blog posts found. Add markdown posts to &quot;content/blog&quot; (or
        the directory you specified for the &quot;gatsby-source-filesystem&quot;
        plugin in gatsby-config.js).
      </p>
    )
  }

  return (
    <Layout>
        <SEO title={title} description={description} path="/all/" lang={lang} />
        <VerticalSpace size={48} />
        <PostsCount>{pluralize(posts.length, "post")}</PostsCount>
        <PostList postList={posts} />
    </Layout>
  )
}

export default AllPage

export const pageQuery = graphql`
  query AllPage($lang: String) {
    site {
      siteMetadata {
        title
      }
    }
    allMarkdownRemark(
      sort: { frontmatter: { date: DESC } }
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
          updated(formatString: "MMMM DD, YYYY")
          title
          description
          tags
        }
      }
    }
  }
`
