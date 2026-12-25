/**
 * Most tags one `GET /habitats/:habitatId/insights?tags=` request accepts, counted after comma
 * parsing. The route validates against it and the MCP Mission context batches under it, so
 * neither side can outgrow the other.
 */
export const INSIGHTS_TAG_MAX = 100;
