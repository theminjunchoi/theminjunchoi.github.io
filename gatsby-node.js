const { createFilePath } = require(`gatsby-source-filesystem`)
const _ = require("lodash")

const EN_SUFFIX = /\.en$/
const localize = (path, lang) => (lang === "en" ? `/en${path}` : path)
const seriesPath = (name, lang) =>
  localize(`/series/${_.replace(name, /\s/g, "-")}`, lang)
const otherLang = lang => (lang === "en" ? "ko" : "en")

exports.createPages = async ({ graphql, actions, reporter }) => {
  const { createPage } = actions

  const postTemplate = require.resolve(`./src/templates/Post.jsx`)
  const seriesTemplate = require.resolve(`./src/templates/Series.jsx`)

  const result = await graphql(`
    {
      postsRemark: allMarkdownRemark(
        sort: { frontmatter: { date: ASC } }
        filter: {
          fileAbsolutePath: { regex: "/contents/posts/" }
          frontmatter: { publish: { eq: true } }
        }
        limit: 1000
      ) {
        nodes {
          id
          fields {
            slug
            lang
            translationKey
          }
          frontmatter {
            series
          }
        }
      }
    }
  `)

  if (result.errors) {
    reporter.panicOnBuild(
      `There was an error loading your blog posts`,
      result.errors
    )
    return
  }

  const allPosts = result.data.postsRemark.nodes
  const byKey = _.groupBy(allPosts, post => post.fields.translationKey)
  const counterpart = post =>
    (byKey[post.fields.translationKey] || []).find(
      other => other.fields.lang !== post.fields.lang
    )

  _.forEach(_.groupBy(allPosts, post => post.fields.lang), (posts, lang) => {
    posts.forEach((post, index) => {
      createPage({
        path: post.fields.slug,
        component: postTemplate,
        context: {
          id: post.id,
          lang,
          series: post.frontmatter.series,
          translationKey: post.fields.translationKey,
          previousPostId: index === 0 ? null : posts[index - 1].id,
          nextPostId: index === posts.length - 1 ? null : posts[index + 1].id,
        },
      })
    })

    _.uniq(posts.map(post => post.frontmatter.series).filter(Boolean)).forEach(
      series => {
        const altSeries = posts
          .filter(post => post.frontmatter.series === series)
          .map(post => counterpart(post))
          .find(other => other && other.frontmatter.series)
        createPage({
          path: seriesPath(series, lang),
          component: seriesTemplate,
          context: {
            series,
            lang,
            altPath: altSeries
              ? seriesPath(altSeries.frontmatter.series, otherLang(lang))
              : localize("/series/", otherLang(lang)),
          },
        })
      }
    )
  })
}

// Every listing page under src/pages also gets an /en/ twin; queries filter on $lang.
const SINGLE_LANG_PAGES = /^\/(404|dev-404-page|about)/

exports.onCreatePage = ({ page, actions }) => {
  if (page.context.lang || SINGLE_LANG_PAGES.test(page.path)) return
  const { createPage, deletePage } = actions
  deletePage(page)
  createPage({ ...page, context: { ...page.context, lang: "ko" } })
  createPage({
    ...page,
    path: localize(page.path, "en"),
    matchPath: page.matchPath && localize(page.matchPath, "en"),
    context: { ...page.context, lang: "en" },
  })
}

exports.onCreateNode = ({ node, actions, getNode }) => {
  const { createNodeField } = actions

  if (node.internal.type === `MarkdownRemark`) {
    const slug = createFilePath({ node, getNode })
    const name = slug.split("/").reverse()[1]
    const lang = EN_SUFFIX.test(name) ? "en" : "ko"
    const key = name.replace(EN_SUFFIX, "")

    createNodeField({ node, name: `slug`, value: localize(`/${key}/`, lang) })
    createNodeField({ node, name: `lang`, value: lang })
    createNodeField({ node, name: `translationKey`, value: key })
  }
}

exports.createSchemaCustomization = ({ actions }) => {
  const { createTypes } = actions
  const typeDefs = `
  type MarkdownRemark implements Node {
    frontmatter: Frontmatter!
  }
  type Frontmatter @dontInfer{
    title: String
    description: String
    date: Date @dateformat
    updated: Date @dateformat
    tags: [String!]
    series: String
    publish: Boolean
  }
  `
  createTypes(typeDefs)
}
