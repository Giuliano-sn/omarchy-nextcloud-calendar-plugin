// CalDAV wire format: request bodies, curl argv, and response parsing.
// Pure functions only — Panel.qml owns the actual Process objects and the
// credential handoff (see its keyringLookup/runCurl helpers). Kept
// dependency-free so it loads under plain node too.

// Namespace prefixes on a multistatus response are server-chosen ("d:",
// "D:", "cal:", "x1:", ...). Stripping any "<word:" / "</word:" right after
// an angle bracket normalizes every response to bare tag names, which turns
// the rest of this file into plain string/regex work instead of a real XML
// parser. This only touches tag *names* (immediately after "<" or "</"),
// never attribute values, so "xmlns:d=..." URLs are untouched.
function stripNsPrefixes(xml) {
  return String(xml || "").replace(/<(\/?)[A-Za-z0-9]+:/g, "<$1")
}

function xmlUnescape(s) {
  return String(s === undefined || s === null ? "" : s)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, function(m, code) { return String.fromCharCode(parseInt(code, 10)) })
    .replace(/&amp;/g, "&")
}

function extractTag(block, tag) {
  var re = new RegExp("<" + tag + "[^>]*>([\\s\\S]*?)</" + tag + ">", "i")
  var m = re.exec(block)
  return m ? xmlUnescape(m[1]) : null
}

function hasSelfOrEmptyTag(block, tag) {
  return new RegExp("<" + tag + "(\\s[^>]*)?/?>", "i").test(block)
}

function extractAllBlocks(xml, tag) {
  var re = new RegExp("<" + tag + "[^>]*>[\\s\\S]*?</" + tag + ">", "gi")
  return xml.match(re) || []
}

// Parses scheme/host/port and path out of an absolute URL. Used to check
// server-returned hrefs against the origin the user actually configured —
// see assertTrustedHref below.
function parseUrlParts(url) {
  var m = /^(https?):\/\/([^\/?#:]+)(?::(\d+))?(\/[^?#]*)?/i.exec(String(url || ""))
  if (!m) return null
  var scheme = m[1].toLowerCase()
  var host = m[2].toLowerCase()
  var port = m[3] || (scheme === "https" ? "443" : "80")
  return { origin: scheme + "://" + host + ":" + port, path: m[4] || "/" }
}

// A CalDAV response (calendar list, event REPORT) can hand back an absolute
// href instead of a server-relative path. If we blindly joinUrl() that and
// then attach the user's Basic-auth credential (via curl -K -), a malicious
// or compromised server can redirect the credential to an attacker-controlled
// origin. Require the exact configured scheme+host+port, and require the
// path to still live under this server's own DAV namespace.
function assertTrustedHref(serverUrl, absoluteUrl) {
  var expected = parseUrlParts(serverUrl)
  var actual = parseUrlParts(absoluteUrl)
  if (!expected || !actual || expected.origin !== actual.origin) {
    throw new Error("Refusing a CalDAV href from an untrusted origin: " + absoluteUrl)
  }
  var prefix = (expected.path.replace(/\/+$/, "") + "/remote.php/dav/").toLowerCase()
  if (actual.path.toLowerCase().indexOf(prefix) !== 0) {
    throw new Error("Refusing a CalDAV href outside the expected DAV path: " + absoluteUrl)
  }
}

function joinUrl(base, path) {
  var b = String(base || "").replace(/\/+$/, "")
  var p = String(path || "")
  if (p.indexOf("http://") === 0 || p.indexOf("https://") === 0) {
    assertTrustedHref(b, p)
    return p
  }
  return b + (p.charAt(0) === "/" ? "" : "/") + p
}

// Adds a scheme if the user typed a bare host, strips trailing slash. Always
// forces https — the app password must never go over the wire in cleartext,
// so an explicit "http://" is upgraded rather than honored.
function normalizeServerUrl(input) {
  var v = String(input || "").trim().replace(/\/+$/, "")
  if (v === "") return ""
  v = v.replace(/^http:\/\//i, "https://")
  if (!/^https:\/\//i.test(v)) v = "https://" + v
  return v
}

function calendarsHomeUrl(serverUrl, username) {
  return joinUrl(serverUrl, "/remote.php/dav/calendars/" + encodeURIComponent(username) + "/")
}

// Escapes a value for a double-quoted curl -K config line (curl supports the
// same backslash escapes there as a C string literal).
function curlConfigEscape(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, "\\\"")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
}

// curl reads "user = \"user:pass\"" from stdin via -K -, so the credential
// never appears in argv (and so never in `ps`/`/proc/<pid>/cmdline`).
function netrcConfigLine(username, password) {
  return "user = \"" + curlConfigEscape(username) + ":" + curlConfigEscape(password) + "\"\n"
}

// Same reasoning as netrcConfigLine, but for the request body: event titles,
// descriptions, and attendees are private and must not show up in argv
// either, so every request body travels over stdin via this config line
// instead of "--data-binary <body>" on the command line.
function dataBinaryConfigLine(body) {
  return "data-binary = \"" + curlConfigEscape(body) + "\"\n"
}

// Bounds how much a single response body curl will hand back (and Panel.qml's
// StdioCollector will buffer). Without this, a malicious/compromised server
// could stream an unbounded response and exhaust memory; --max-time alone
// only bounds wall-clock time, not size. curl enforces this during transfer
// and fails closed (exit 63) once the cap is exceeded.
var MAX_RESPONSE_BYTES = 20 * 1024 * 1024

function baseCurlArgs() {
  return ["curl", "-fsS", "--max-time", "12", "--max-filesize", String(MAX_RESPONSE_BYTES), "-K", "-"]
}

function propfindCalendarsRequest(serverUrl, username, password) {
  var body = '<?xml version="1.0" encoding="utf-8" ?>'
    + '<d:propfind xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">'
    + '<d:prop><d:resourcetype/><d:displayname/></d:prop>'
    + '</d:propfind>'
  var url = calendarsHomeUrl(serverUrl, username)
  var argv = baseCurlArgs().concat([
    "-X", "PROPFIND",
    "--header", "Depth: 1",
    "--header", "Content-Type: application/xml; charset=utf-8",
    url
  ])
  var stdin = netrcConfigLine(username, password) + dataBinaryConfigLine(body)
  return { argv: argv, stdin: stdin, url: url }
}

function parseCalendarList(xmlText, homeUrl) {
  var xml = stripNsPrefixes(String(xmlText || ""))
  var responses = extractAllBlocks(xml, "response")
  var calendars = []
  for (var i = 0; i < responses.length; i++) {
    var block = responses[i]
    if (!hasSelfOrEmptyTag(block, "calendar")) continue
    var href = extractTag(block, "href")
    if (!href) continue
    // The home collection itself sometimes echoes back with resourcetype
    // collection-only in older servers; guard by requiring the href to be
    // longer than the home path.
    if (homeUrl && href.replace(/\/+$/, "") === homeUrl.replace(/^https?:\/\/[^\/]+/, "").replace(/\/+$/, "")) continue
    var displayName = extractTag(block, "displayname")
    var segments = href.replace(/\/+$/, "").split("/")
    var fallback = decodeURIComponent(segments[segments.length - 1] || href)
    calendars.push({ href: href, displayName: displayName && displayName.trim() !== "" ? displayName : fallback })
  }
  return calendars
}

function reportEventsRequest(serverUrl, calendarHref, username, password, startDate, endDateExclusive, ModelLib) {
  var startStamp = ModelLib.toUTCStamp(startDate)
  var endStamp = ModelLib.toUTCStamp(endDateExclusive)
  var body = '<?xml version="1.0" encoding="utf-8" ?>'
    + '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'
    + '<d:prop><d:getetag/>'
    + '<c:calendar-data><c:expand start="' + startStamp + '" end="' + endStamp + '"/></c:calendar-data>'
    + '</d:prop>'
    + '<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">'
    + '<c:time-range start="' + startStamp + '" end="' + endStamp + '"/>'
    + '</c:comp-filter></c:comp-filter></c:filter>'
    + '</c:calendar-query>'
  var url = joinUrl(serverUrl, calendarHref)
  var argv = baseCurlArgs().concat([
    "-X", "REPORT",
    "--header", "Depth: 1",
    "--header", "Content-Type: application/xml; charset=utf-8",
    url
  ])
  var stdin = netrcConfigLine(username, password) + dataBinaryConfigLine(body)
  return { argv: argv, stdin: stdin, url: url }
}

function parseEventsFromReport(xmlText) {
  var xml = stripNsPrefixes(String(xmlText || ""))
  var responses = extractAllBlocks(xml, "response")
  var out = []
  for (var i = 0; i < responses.length; i++) {
    var block = responses[i]
    var href = extractTag(block, "href")
    var ics = extractTag(block, "calendar-data")
    if (!href || !ics) continue
    out.push({ href: href, ics: ics })
  }
  return out
}

// For an update, `existingHref` (captured from the REPORT that returned the
// event) MUST be used as-is: Nextcloud's CalDAV backend does not always
// store an object under "<uid>.ics" — it may assign its own resource name
// on creation — so re-deriving the path from the uid can 404 or, worse,
// create a duplicate. Only a brand-new event (isCreate, no existingHref
// yet) is addressed by "<calendarHref>/<uid>.ics".
function putEventRequest(serverUrl, calendarHref, existingHref, username, password, uid, icsBody, isCreate) {
  var url = (!isCreate && existingHref)
    ? joinUrl(serverUrl, existingHref)
    : joinUrl(serverUrl, calendarHref.replace(/\/+$/, "") + "/" + uid + ".ics")
  var argv = baseCurlArgs().concat([
    "-X", "PUT",
    "--header", "Content-Type: text/calendar; charset=utf-8"
  ])
  if (isCreate) argv = argv.concat(["--header", "If-None-Match: *"])
  argv = argv.concat([url])
  var stdin = netrcConfigLine(username, password) + dataBinaryConfigLine(icsBody)
  return { argv: argv, stdin: stdin, url: url }
}

function deleteEventRequest(serverUrl, hrefOrPath, username, password) {
  var url = joinUrl(serverUrl, hrefOrPath)
  var argv = baseCurlArgs().concat(["-X", "DELETE", url])
  return { argv: argv, stdin: netrcConfigLine(username, password), url: url }
}

if (typeof module !== "undefined") {
  module.exports = {
    stripNsPrefixes: stripNsPrefixes,
    xmlUnescape: xmlUnescape,
    extractTag: extractTag,
    extractAllBlocks: extractAllBlocks,
    joinUrl: joinUrl,
    normalizeServerUrl: normalizeServerUrl,
    calendarsHomeUrl: calendarsHomeUrl,
    netrcConfigLine: netrcConfigLine,
    propfindCalendarsRequest: propfindCalendarsRequest,
    parseCalendarList: parseCalendarList,
    reportEventsRequest: reportEventsRequest,
    parseEventsFromReport: parseEventsFromReport,
    putEventRequest: putEventRequest,
    deleteEventRequest: deleteEventRequest
  }
}
