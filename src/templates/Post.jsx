import React, { useEffect } from "react"
import SEO from "components/SEO"
import { graphql } from "gatsby"

import Layout from "components/Layout"
import Article from "components/Article"

import { siteUrl } from "../../gatsby-meta-config"
import { incrementViewCount } from "../utils/supabase"
import { localize } from "utils/i18n"

const Post = ({ data, pageContext }) => {
  const { lang } = pageContext
  const post = data.markdownRemark
  const { previous, next, seriesList, translation } = data

  const { title, date, updated, tags, series } = post.frontmatter
  const { excerpt } = post
  const { readingTime, slug } = post.fields

  useEffect(() => {
    incrementViewCount(slug)
  }, [slug])

  let filteredSeries = []
  if (series !== null) {
    filteredSeries = seriesList.edges.map(seriesPost => {
      if (seriesPost.node.id === post.id) {
        return {
          ...seriesPost.node,
          currentPost: true,
        }
      } else {
        return {
          ...seriesPost.node,
          currentPost: false,
        }
      }
    })
  }

  return (
    <Layout alternatePath={translation ? translation.fields.slug : localize("/", lang === "en" ? "ko" : "en")}>
      <SEO
        title={title}
        description={excerpt}
        lang={lang}
        url={`${siteUrl.replace(/\/$/, "")}${slug}`}
        alternates={translation && { [lang]: slug, [translation.fields.lang]: translation.fields.slug }}
      />
      <Article>
        <Article.Header
          title={title}
          date={date}
          updated={updated}
          tags={tags}
          minToRead={Math.round(readingTime.minutes)}
        />
        {filteredSeries.length > 0 && (
          <Article.Series header={series} series={filteredSeries} />
        )}
        <Article.Body html={post.html} />
        <Article.Footer previous={previous} next={next} title={title} />
      </Article>
    </Layout>
  )
}

export default Post

export const pageQuery = graphql`
  query BlogPostBySlug(
    $id: String!
    $lang: String!
    $translationKey: String!
    $series: String
    $previousPostId: String
    $nextPostId: String
  ) {
    site {
      siteMetadata {
        title
      }
    }
    markdownRemark(id: { eq: $id }) {
      id
      excerpt(pruneLength: 200, truncate: true)
      html
      frontmatter {
        title
        date(formatString: "MMMM DD, YYYY")
        updated(formatString: "MMMM DD, YYYY")
        tags
        series
      }
      fields {
        slug
        readingTime {
          minutes
        }
      }
    }
    seriesList: allMarkdownRemark(
      sort: { order: ASC, fields: [frontmatter___date] }
      filter: {
        frontmatter: { series: { eq: $series }, publish: { eq: true } }
        fields: { lang: { eq: $lang } }
      }
    ) {
      edges {
        node {
          id
          fields {
            slug
          }
          frontmatter {
            title
          }
        }
      }
    }
    translation: markdownRemark(
      fields: { translationKey: { eq: $translationKey }, lang: { ne: $lang } }
      frontmatter: { publish: { eq: true } }
    ) {
      fields {
        slug
        lang
      }
    }
    previous: markdownRemark(id: { eq: $previousPostId }) {
      fields {
        slug
      }
      frontmatter {
        title
      }
    }
    next: markdownRemark(id: { eq: $nextPostId }) {
      fields {
        slug
      }
      frontmatter {
        title
      }
    }
  }
`
