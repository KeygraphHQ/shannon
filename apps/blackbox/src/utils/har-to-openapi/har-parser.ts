import { readFile } from 'node:fs/promises';

// HAR types (HAR 1.2 spec uses arrays for headers, cookies, queryString)
export interface HarHeader {
  name: string;
  value: string;
}

export interface HarCookie {
  name: string;
  value: string;
  path?: string;
  domain?: string;
  expires?: string;
  httpOnly?: boolean;
  secure?: boolean;
}

export interface HarQueryParam {
  name: string;
  value: string;
}

export interface HarPostData {
  mimeType: string;
  text?: string;
  params?: Array<{ name: string; value: string }>;
}

export interface HarContent {
  size: number;
  compression?: number;
  mimeType: string;
  text?: string;
  encoding?: string; // 'base64' if content is base64-encoded
}

export interface HarRequest {
  method: string;
  url: string;
  httpVersion: string;
  cookies: HarCookie[];
  headers: HarHeader[];
  queryString: HarQueryParam[];
  postData?: HarPostData;
  headersSize: number;
  bodySize: number;
}

export interface HarResponse {
  status: number;
  statusText: string;
  httpVersion: string;
  cookies: HarCookie[];
  headers: HarHeader[];
  content: HarContent;
  redirectURL: string;
  headersSize: number;
  bodySize: number;
}

export interface HarTimings {
  blocked?: number;
  dns?: number;
  connect?: number;
  ssl?: number;
  send: number;
  wait: number;
  receive: number;
}

export interface HarEntry {
  startedDateTime: string;
  time: number;
  request: HarRequest;
  response: HarResponse;
  cache: Record<string, unknown>;
  timings: HarTimings;
  serverIPAddress?: string;
  connection?: string;
  comment?: string;
}

export interface HarCreator {
  name: string;
  version: string;
  comment?: string;
}

export interface HarLog {
  version: string;
  creator: HarCreator;
  browser?: { name: string; version: string };
  pages?: unknown[];
  entries: HarEntry[];
  comment?: string;
}

export interface HarFile {
  log: HarLog;
}

// Normalized types (headers as Record for easier access)
export interface NormalizedHeaders {
  [key: string]: string;
}

export interface NormalizedRequest {
  method: string;
  url: string;
  httpVersion: string;
  headers: NormalizedHeaders;
  queryParams: NormalizedHeaders;
  body?: string | undefined;
  contentType?: string | undefined;
}

export interface NormalizedResponse {
  status: number;
  statusText: string;
  headers: NormalizedHeaders;
  setCookies?: string[] | undefined;
  body?: string | undefined;
  contentType?: string | undefined;
}

export interface NormalizedHarEntry {
  startedDateTime: string;
  time: number;
  request: NormalizedRequest;
  response: NormalizedResponse;
}

export interface ParsedHar {
  version: string;
  creator: HarCreator;
  entries: NormalizedHarEntry[];
  rawEntries: HarEntry[];
}

// Result types following existing pattern
export type ParseResult = { success: true; data: ParsedHar } | { success: false; error: string };

/**
 * Normalize HAR headers array to a Record object with lowercase keys.
 * Duplicate headers are concatenated with comma.
 */
export function normalizeHeaders(headers: HarHeader[]): NormalizedHeaders {
  const result: NormalizedHeaders = {};
  for (const header of headers) {
    const key = header.name.toLowerCase();
    if (result[key]) {
      result[key] += `, ${header.value}`;
    } else {
      result[key] = header.value;
    }
  }
  return result;
}

/**
 * Normalize query string array to a Record object.
 */
export function normalizeQueryParams(params: HarQueryParam[]): NormalizedHeaders {
  const result: NormalizedHeaders = {};
  for (const param of params) {
    // For duplicate params, keep last value (common convention)
    result[param.name] = param.value;
  }
  return result;
}

/**
 * Decode content that may be base64-encoded.
 */
export function decodeContent(content: HarContent | undefined): string | undefined {
  if (!content || !content.text) {
    return undefined;
  }

  if (content.encoding === 'base64') {
    try {
      return Buffer.from(content.text, 'base64').toString('utf-8');
    } catch {
      // If decoding fails, return as-is
      return content.text;
    }
  }

  return content.text;
}

/**
 * Check if an entry should be included (filter out non-HTTP entries).
 */
function shouldIncludeEntry(entry: HarEntry): boolean {
  const url = entry.request.url.toLowerCase();

  // Skip websocket upgrades
  if (entry.request.headers.some((h) => h.name.toLowerCase() === 'upgrade' && h.value.toLowerCase() === 'websocket')) {
    return false;
  }

  // Skip non-http(s) protocols
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    return false;
  }

  return true;
}

/**
 * Normalize a HAR entry to a simplified format.
 */
function normalizeEntry(entry: HarEntry): NormalizedHarEntry {
  const reqHeaders = normalizeHeaders(entry.request.headers);
  const respHeaders = normalizeHeaders(entry.response.headers);

  const setCookies: string[] = entry.response.headers
    .filter((h) => h.name.toLowerCase() === 'set-cookie')
    .map((h) => h.value);

  return {
    startedDateTime: entry.startedDateTime,
    time: entry.time,
    request: {
      method: entry.request.method,
      url: entry.request.url,
      httpVersion: entry.request.httpVersion,
      headers: reqHeaders,
      queryParams: normalizeQueryParams(entry.request.queryString),
      body: entry.request.postData?.text,
      contentType: reqHeaders['content-type'],
    },
    response: {
      status: entry.response.status,
      statusText: entry.response.statusText,
      headers: respHeaders,
      setCookies: setCookies.length > 0 ? setCookies : undefined,
      body: decodeContent(entry.response.content),
      contentType: respHeaders['content-type'],
    },
  };
}

/**
 * Parse a HAR JSON string.
 */
export function parseHar(content: string): ParseResult {
  try {
    const har = JSON.parse(content) as HarFile;

    if (!har.log) {
      return { success: false, error: 'Invalid HAR: missing "log" property' };
    }

    if (!Array.isArray(har.log.entries)) {
      return { success: false, error: 'Invalid HAR: missing or invalid "entries" array' };
    }

    const filteredEntries = har.log.entries.filter((entry) => {
      try {
        return shouldIncludeEntry(entry);
      } catch {
        return false;
      }
    });
    const normalizedEntries = filteredEntries.flatMap((entry) => {
      try {
        return [normalizeEntry(entry)];
      } catch {
        return [];
      }
    });

    return {
      success: true,
      data: {
        version: har.log.version,
        creator: har.log.creator,
        entries: normalizedEntries,
        rawEntries: filteredEntries,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, error: `Failed to parse HAR JSON: ${message}` };
  }
}

/**
 * Read and parse a HAR file.
 */
export async function parseHarFile(filePath: string): Promise<ParseResult> {
  try {
    const content = await readFile(filePath, 'utf-8');
    return parseHar(content);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, error: `Failed to read HAR file: ${message}` };
  }
}
