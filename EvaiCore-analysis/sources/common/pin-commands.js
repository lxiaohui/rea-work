const PIN_COMMANDS = {
  // Launch global gallery app (used for cookie init)
  RUN_BROWSER_APPLICATION: 'pin:run-browser-application',

  // Home images
  HOME_IMAGES: 'pin:home-images',
  // Search images
  SEARCH_IMAGES: 'pin:search-images',
  // Detail
  GET_DETAIL: 'pin:get-detail',
  // Related cases
  GET_RELATED_CASE: 'pin:get-related-case',
  // Collection list
  GET_IMAGE_COLLECTION: 'pin:get-image-collection',
  // Collection content
  GET_IMAGE_COLLECTION_CONTENT: 'pin:get-image-collection-content',

  // Recommend tags
  GET_RECOMMEND_TAGS: 'pin:get-recommend-tags',
  // Recommend images
  GET_RECOMMEND_IMAGES: 'pin:get-recommend-images',
  // Recommend words
  GET_RECOMMEND_WORDS: 'pin:get-recommend-words',
  // Cookie status
  CHECK_COOKIE_STATUS: 'pin:check-cookie-status',
  // Clear cookies
  CLEAR_COOKIES: 'pin:clear-cookies',
  // Regenerate device info
  REGENERATE_DEVICE_INFO: 'pin:regenerate-device-info',
}

module.exports = { PIN_COMMANDS }
