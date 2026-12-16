/**
 * API Client Configuration
 *
 * This file sets up the HTTP client used by generated API code.
 *
 * Features:
 * - Delegates to the SDK's UmbracoManagementClient for real API calls
 * - Mock mode for eval subprocess (set USE_MOCK_API=true)
 * - Full response support for API helpers (returnFullResponse option)
 *
 * For unit tests, MSW intercepts requests. See src/mocks/ for setup.
 * For eval tests, USE_MOCK_API=true uses the built-in mock store (eval subprocess, no MSW).
 */

import { v4 as uuid } from "uuid";
import {
  UmbracoManagementClient,
  type HttpResponse,
} from "@umbraco-cms/mcp-server-sdk";

// Inline mock store is for eval subprocesses where MSW isn't available.
// When jest is running (JEST_WORKER_ID is set), MSW handles mocking instead.
const isMockMode = () => process.env.USE_MOCK_API === "true" && !process.env.JEST_WORKER_ID;

// ============================================================================
// Mock Data Store (for eval tests running in subprocess)
// ============================================================================

interface MockItem {
  id: string;
  name: string;
  description: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

const mockItems: Map<string, MockItem> = new Map();

function initializeMockData() {
  if (mockItems.size === 0) {
    const sampleItems: Omit<MockItem, "id" | "createdAt" | "updatedAt">[] = [
      { name: "Sample Item 1", description: "First sample item", isActive: true },
      { name: "Sample Item 2", description: "Second sample item", isActive: true },
      { name: "Inactive Item", description: "This item is inactive", isActive: false },
    ];

    sampleItems.forEach((item) => {
      const id = uuid();
      const now = new Date().toISOString();
      mockItems.set(id, { ...item, id, createdAt: now, updatedAt: now });
    });
  }
}

/** Body of a mock create/update request. */
interface MockItemInput {
  name: string;
  description?: string | null;
  isActive?: boolean;
}

interface RequestConfig {
  method?: string;
  url?: string;
  data?: unknown;
  params?: Record<string, unknown>;
  headers?: Record<string, string>;
  [key: string]: unknown;
}

function handleMockRequest<T>(config: RequestConfig): HttpResponse<T> {
  initializeMockData();

  const { method: rawMethod, url, data } = config;
  const method = rawMethod?.toLowerCase();
  const path = url || "";

  // GET /item - List all items
  if (method === "get" && path === "/item") {
    const params = (config.params || {}) as Record<string, string>;
    const skip = parseInt(params.skip) || 0;
    const take = parseInt(params.take) || 100;
    const items = Array.from(mockItems.values()).slice(skip, skip + take);
    return createMockResponse(200, { total: mockItems.size, items } as T);
  }

  // GET /item/search - Search items
  if (method === "get" && path === "/item/search") {
    const params = (config.params || {}) as Record<string, string>;
    const query = (params.query || "").toLowerCase();
    const skip = parseInt(params.skip) || 0;
    const take = parseInt(params.take) || 100;
    const filtered = Array.from(mockItems.values()).filter(
      (item) => item.name.toLowerCase().includes(query) || item.description?.toLowerCase().includes(query)
    );
    return createMockResponse(200, { total: filtered.length, items: filtered.slice(skip, skip + take) } as T);
  }

  // GET /item/:id - Get single item
  const getItemMatch = path.match(/^\/item\/([a-f0-9-]+)$/i);
  if (method === "get" && getItemMatch) {
    const id = getItemMatch[1];
    const item = mockItems.get(id);
    if (!item) {
      return createMockResponse(404, { type: "https://tools.ietf.org/html/rfc7231#section-6.5.4", title: "Not Found", status: 404, detail: `Item with id '${id}' not found` } as T);
    }
    return createMockResponse(200, item as T);
  }

  // POST /item - Create item
  if (method === "post" && path === "/item") {
    const body = (typeof data === "string" ? JSON.parse(data) : data) as MockItemInput;
    const id = uuid();
    const now = new Date().toISOString();
    const newItem: MockItem = { id, name: body.name, description: body.description || null, isActive: body.isActive ?? true, createdAt: now, updatedAt: now };
    mockItems.set(id, newItem);
    return createMockResponse(201, undefined as T, { location: `/item/${id}` });
  }

  // PUT /item/:id - Update item
  const updateItemMatch = path.match(/^\/item\/([a-f0-9-]+)$/i);
  if (method === "put" && updateItemMatch) {
    const id = updateItemMatch[1];
    const item = mockItems.get(id);
    if (!item) {
      return createMockResponse(404, { type: "https://tools.ietf.org/html/rfc7231#section-6.5.4", title: "Not Found", status: 404, detail: `Item with id '${id}' not found` } as T);
    }
    const body = (typeof data === "string" ? JSON.parse(data) : data) as MockItemInput;
    const updatedItem: MockItem = { ...item, name: body.name, description: body.description ?? item.description, isActive: body.isActive ?? item.isActive, updatedAt: new Date().toISOString() };
    mockItems.set(id, updatedItem);
    return createMockResponse(200, undefined as T);
  }

  // DELETE /item/:id - Delete item
  const deleteItemMatch = path.match(/^\/item\/([a-f0-9-]+)$/i);
  if (method === "delete" && deleteItemMatch) {
    const id = deleteItemMatch[1];
    if (!mockItems.has(id)) {
      return createMockResponse(404, { type: "https://tools.ietf.org/html/rfc7231#section-6.5.4", title: "Not Found", status: 404, detail: `Item with id '${id}' not found` } as T);
    }
    mockItems.delete(id);
    return createMockResponse(200, undefined as T);
  }

  return createMockResponse(404, { type: "https://tools.ietf.org/html/rfc7231#section-6.5.4", title: "Not Found", status: 404, detail: `Endpoint not found: ${method?.toUpperCase()} ${path}` } as T);
}

function createMockResponse<T>(status: number, data: T, headers: Record<string, string> = {}): HttpResponse<T> {
  return { data, status, statusText: status === 200 ? "OK" : status === 201 ? "Created" : "Error", headers };
}

// ============================================================================
// Main Client Instance
// ============================================================================

/**
 * Custom fetch-based instance for API calls.
 * Used by Orval-generated code.
 *
 * - Unit tests: MSW intercepts requests
 * - Eval tests: USE_MOCK_API=true uses built-in mock store
 * - Real mode: Delegates to SDK's UmbracoManagementClient
 */
export const customInstance = async <T>(
  config: RequestConfig,
  options?: RequestConfig
): Promise<HttpResponse<T> | T> => {
  const mergedConfig = { ...config, ...options };
  const returnFullResponse = mergedConfig.returnFullResponse === true;

  // Mock mode for eval tests (subprocess)
  if (isMockMode()) {
    const response = handleMockRequest<T>(mergedConfig);
    if (!returnFullResponse && response.status >= 400) {
      throw Object.assign(new Error(`Request failed with status code ${response.status}`), {
        response,
        status: response.status,
      });
    }
    return returnFullResponse ? response : response.data;
  }

  // Real API mode — delegate to the SDK's UmbracoManagementClient
  // RequestConfig marks url/method optional; every caller here sets them.
  return UmbracoManagementClient<T>(
    mergedConfig as Parameters<typeof UmbracoManagementClient>[0],
    mergedConfig as Parameters<typeof UmbracoManagementClient>[1],
  );
};

export default customInstance;

// ============================================================================
// Helper Constants for API Calls
// ============================================================================

/**
 * Pass this as the options parameter to capture the full HTTP response
 * instead of just the response data.
 */
export const CAPTURE_RAW_HTTP_RESPONSE = { returnFullResponse: true };

// ============================================================================
// Client Singleton for API Helpers
// ============================================================================

/**
 * API client interface matching the generated client structure.
 * This is used by the toolkit's API helpers.
 */
export interface ExampleApiClient {
  getItems: (params?: { skip?: number; take?: number }, options?: RequestConfig) => Promise<unknown>;
  getItemById: (id: string, options?: RequestConfig) => Promise<unknown>;
  createItem: (data: { name: string; description?: string; isActive?: boolean }, options?: RequestConfig) => Promise<unknown>;
  updateItem: (id: string, data: { name: string; description?: string; isActive?: boolean }, options?: RequestConfig) => Promise<unknown>;
  deleteItem: (id: string, options?: RequestConfig) => Promise<unknown>;
  searchItems: (params: { query: string; skip?: number; take?: number }, options?: RequestConfig) => Promise<unknown>;
}

// Singleton client instance
let clientInstance: ExampleApiClient | null = null;

/**
 * Gets the API client instance.
 * Creates the client on first call.
 */
export function getClient(): ExampleApiClient {
  if (!clientInstance) {
    clientInstance = {
      getItems: (params, options) =>
        customInstance({ method: "get", url: "/umbraco/example/api/v1/item", params }, options),
      getItemById: (id, options) =>
        customInstance({ method: "get", url: `/umbraco/example/api/v1/item/${id}` }, options),
      createItem: (data, options) =>
        customInstance({ method: "post", url: "/umbraco/example/api/v1/item", data }, options),
      updateItem: (id, data, options) =>
        customInstance({ method: "put", url: `/umbraco/example/api/v1/item/${id}`, data }, options),
      deleteItem: (id, options) =>
        customInstance({ method: "delete", url: `/umbraco/example/api/v1/item/${id}` }, options),
      searchItems: (params, options) =>
        customInstance({ method: "get", url: "/umbraco/example/api/v1/item/search", params }, options),
    };
  }
  return clientInstance;
}

/**
 * Example API client class for use with toolkit's configureApiClient.
 */
export const ExampleApiClient = {
  getClient,
};
