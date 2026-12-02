// =====================================================
// OGREs globe
// Project locations come from a published Google Sheet.
// The land basemap is drawn in the browser from Natural
// =====================================================

// ---------- Settings ----------
const SHEET_URL =
  "https://docs.google.com/spreadsheets/d/e/2PACX-1vQCrUJH-IyyRMocINP2zOII0z2EQPa8qhEBidLSr2mjoW-EY5iSqunaSD_ZklMjoas0z7aUPim3JOfb/pub?output=csv";
const LAND_URL = "https://cdn.jsdelivr.net/npm/world-atlas@2.0.2/land-50m.json";

const COLORS = {
  ocean: "#dfe3e6",
  land: "#f7f7f7",
  coast: "#bdbdbd",
  background: "#ffffff"
};

const CATEGORY_COLORS = {
  "Ice Flow": "#125ae1",
  "Altimetry": "#9852d9",
  "Reflectometry": "#f44e8a",
  "Education": "#f96502"
};
const DEFAULT_COLOR = "#ffffff";

// Marker diameter in screen pixels, scaled by "Size (Quantity)"
const MIN_SIZE = 6;
const MAX_SIZE = 20;

const TILE_SIZE = 256;                 // pixel size of each basemap tile
const CACHE_KEY = "ogres-sheet-csv";   // last sheet copy, for instant reloads

// ---------- Viewer ----------
const viewer = new Cesium.Viewer("cesiumContainer", {
  baseLayer: false,                       // no Cesium ion imagery
  skyBox: false,
  skyAtmosphere: false,
  baseLayerPicker: false,
  geocoder: false,
  homeButton: false,
  sceneModePicker: false,
  navigationHelpButton: false,
  animation: false,
  timeline: false,
  fullscreenButton: false,
  selectionIndicator: false,
  infoBox: true,
  requestRenderMode: true,                // redraw only when something changes
  maximumRenderTimeChange: Infinity,
  msaaSamples: 4,                         // smoother edges
  useBrowserRecommendedResolution: false  // sharp on high-DPI screens
});

const scene = viewer.scene;
scene.backgroundColor = Cesium.Color.fromCssColorString(COLORS.background);
scene.globe.baseColor = Cesium.Color.fromCssColorString(COLORS.ocean);
scene.globe.showGroundAtmosphere = false;
scene.globe.enableLighting = false;
scene.fog.enabled = false;
if (scene.sun) scene.sun.show = false;
if (scene.moon) scene.moon.show = false;

// ---------- Info box ----------
// Removing the sandbox lets links in the popup open
viewer.infoBox.frame.removeAttribute("sandbox");
viewer.infoBox.frame.addEventListener("load", () => {
  const doc = viewer.infoBox.frame.contentDocument;
  const style = doc.createElement("style");
  style.textContent = `
    body, body * {
      font-family: Avenir, "Avenir Next", Helvetica, Arial, sans-serif !important;
      color: #333 !important;
    }
    b, strong { font-weight: bold !important; }
  `;
  doc.head.appendChild(style);
});

// ---------- Start (land and points load in parallel) ----------
loadLand().catch(err => console.error("Land layer failed to load:", err));
loadPoints();

// =====================================================
// Land basemap
// Land and coastlines are painted onto 2D canvas tiles and
// shown as an imagery layer: flat color, no shading, and
// no 3D geometry to build.
// =====================================================
async function loadLand() {
  const topology = await (await fetch(LAND_URL)).json();
  const land = topojson.feature(topology, topology.objects.land);
  const coast = topojson.mesh(topology, topology.objects.land);

  const features = land.type === "FeatureCollection" ? land.features : [land];
  const polygons = features.flatMap(f =>
    f.geometry.type === "Polygon" ? [f.geometry.coordinates] : f.geometry.coordinates
  );

  // Every ring (outer edges and lake holes) is handled on its own;
  // the evenodd fill turns overlapping rings into holes
  const landRings = polygons
    .flat()
    .map(prepareRing)
    .filter(Boolean) // skip leftover slivers with nothing to draw
    .map(coords => withBounds({ coords }));
  const coastLines = prepareCoastlines(coast.coordinates).map(coords => withBounds({ coords }));

  console.info(`Land layer: ${landRings.length} shapes, ${coastLines.length} coastline segments`);

  const tilingScheme = new Cesium.GeographicTilingScheme();
  const provider = new Cesium.TileCoordinatesImageryProvider({
    tilingScheme,
    tileWidth: TILE_SIZE,
    tileHeight: TILE_SIZE
  });
  provider.requestImage = (x, y, level) =>
    drawTile(tilingScheme.tileXYToRectangle(x, y, level), landRings, coastLines);

  viewer.imageryLayers.addImageryProvider(provider);
}

// Shapes that cross the 180° line extend past ±180, so each one is
// also drawn shifted a full turn left and right to fill both sides
const WRAP_OFFSETS = [-360, 0, 360];

function drawTile(rect, landRings, coastLines) {
  const west = Cesium.Math.toDegrees(rect.west);
  const east = Cesium.Math.toDegrees(rect.east);
  const south = Cesium.Math.toDegrees(rect.south);
  const north = Cesium.Math.toDegrees(rect.north);
  const scale = TILE_SIZE / (east - west); // pixels per degree
  const pad = 2 / scale;                   // 2 px margin, so edge strokes aren't cut

  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = TILE_SIZE;
  const ctx = canvas.getContext("2d");

  // Traces every shape that touches this tile, at each wrap offset
  const traceAll = (shapes, closed) => {
    ctx.beginPath();
    for (const shape of shapes) {
      if (shape.n < south - pad || shape.s > north + pad) continue;
      for (const off of WRAP_OFFSETS) {
        if (shape.e + off < west - pad || shape.w + off > east + pad) continue;
        shape.coords.forEach(([lon, lat], i) => {
          const px = (lon + off - west) * scale;
          const py = (north - lat) * scale;
          i ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
        });
        if (closed) ctx.closePath();
      }
    }
  };

  ctx.fillStyle = COLORS.ocean;
  ctx.fillRect(0, 0, TILE_SIZE, TILE_SIZE);

  traceAll(landRings, true);
  ctx.fillStyle = COLORS.land;
  ctx.fill("evenodd");

  traceAll(coastLines, false);
  ctx.strokeStyle = COLORS.coast;
  ctx.lineWidth = 1;
  ctx.lineJoin = "round";
  ctx.stroke();

  return Promise.resolve(canvas);
}

// Adds a bounding box (w, e, s, n) used to skip shapes outside a tile
function withBounds(shape) {
  let w = Infinity, e = -Infinity, s = 90, n = -90;
  for (const [lon, lat] of shape.coords) {
    if (lon < w) w = lon;
    if (lon > e) e = lon;
    if (lat < s) s = lat;
    if (lat > n) n = lat;
  }
  return Object.assign(shape, { w, e, s, n });
}

// Makes longitudes continuous across the 180° line (179 → 181, not 179 → -179)
function unwrap(coords) {
  const out = [];
  coords.forEach(([lon, lat], i) => {
    if (i === 0) return out.push([lon, lat]);
    let d = lon - coords[i - 1][0];
    if (d > 180) d -= 360;
    if (d < -180) d += 360;
    out.push([out[i - 1][0] + d, lat]);
  });
  return out;
}

// Only a ring whose longitude goes all the way around (Antarctica) encloses
// a pole; it gets closed along the pole edge so it fills the right side.
// Returns null for slivers that sit entirely on a pole.
function prepareRing(ring) {
  const pts = unwrap(ring.filter(([, lat]) => Math.abs(lat) < 89.99));
  if (pts.length < 3) return null;

  const turn = pts[pts.length - 1][0] - pts[0][0];

  if (Math.abs(turn) > 180) {
    const meanLat = pts.reduce((sum, p) => sum + p[1], 0) / pts.length;
    const pole = meanLat < 0 ? -90 : 90;
    pts.push([pts[pts.length - 1][0], pole], [pts[0][0], pole]);
  }
  return pts;
}

// Removes the data's artificial edges (at the poles and along the 180° seam)
// so only real coastline is stroked
function prepareCoastlines(lines) {
  const out = [];
  for (const line of lines) {
    let segment = [];
    const finish = () => {
      if (segment.length > 1) out.push(unwrap(segment));
      segment = [];
    };

    line.forEach(([lon, lat], i) => {
      const prev = line[i - 1];
      if (Math.abs(lat) >= 89.99) return finish();
      if (prev && Math.abs(lon) >= 179.99 && Math.abs(prev[0]) >= 179.99) finish();
      segment.push([lon, lat]);
    });
    finish();
  }
  return out;
}

// =====================================================
// Project points
// Shows the last saved copy of the sheet immediately, then
// refreshes from Google and redraws only if anything changed.
// =====================================================
async function loadPoints() {
  const cached = readCache();
  if (cached) renderPoints(cached);

  try {
    const res = await fetch(SHEET_URL);
    const csv = await res.text();
    if (!res.ok || csv.trimStart().startsWith("<")) {
      throw new Error("The sheet didn't return CSV. Is it still published to the web?");
    }
    if (csv !== cached) {
      renderPoints(csv);
      writeCache(csv);
    }
  } catch (err) {
    console.error("Google Sheet failed to load:", err);
  }
}

function renderPoints(csv) {
  const rows = Papa.parse(csv, { header: true, skipEmptyLines: true }).data.filter(
    r => Number.isFinite(parseFloat(r["Latitude"])) && Number.isFinite(parseFloat(r["Longitude"]))
  );

  const values = rows.map(r => parseFloat(r["Size (Quantity)"])).filter(Number.isFinite);
  const min = Math.min(...values);
  const range = Math.max(...values) - min || 1;

  viewer.entities.suspendEvents();
  viewer.entities.removeAll();

  for (const r of rows) {
    const value = parseFloat(r["Size (Quantity)"]);
    const size = Number.isFinite(value)
      ? MIN_SIZE + ((value - min) / range) * (MAX_SIZE - MIN_SIZE)
      : MIN_SIZE;

    viewer.entities.add({
      name: r["Location"],
      description: buildDescription(r),
      // Raised slightly off the surface; smaller markers sit higher so they draw on top
      position: Cesium.Cartesian3.fromDegrees(
        parseFloat(r["Longitude"]),
        parseFloat(r["Latitude"]),
        5000 + (MAX_SIZE - size) * 500
      ),
      point: {
        pixelSize: size,
        color: Cesium.Color.fromCssColorString(categoryColor(r)),
        outlineColor: Cesium.Color.BLACK,
        outlineWidth: 1,
        scaleByDistance: new Cesium.NearFarScalar(1.0e6, 1.6, 2.0e7, 1.0) // grow a little when zoomed in
      }
    });
  }

  viewer.entities.resumeEvents();
  buildLegend(rows);
  scene.requestRender();
}

// A row can list several categories ("Ice Flow, Education"); the first sets its color
function categoriesOf(row) {
  return (row["Color (Category)"] || "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
}

function categoryColor(row) {
  return CATEGORY_COLORS[categoriesOf(row)[0]] || DEFAULT_COLOR;
}

function buildDescription(r) {
  const url = r["Project or Data URL"];
  return `
    <b>Category:</b> ${r["Color (Category)"] || "—"}<br/>
    <b>Size:</b> ${r["Size (Quantity)"] || "—"}<br/>
    <b>Start Year:</b> ${r["Start Year"] || "—"}<br/>
    <b>End Year:</b> ${r["End Year"] || "—"}<br/><br/>
    ${r["Project"] || ""}
    ${url ? `<br/><br/><b>Link:</b> <a href="${url}" target="_blank" rel="noopener">${url}</a>` : ""}
  `;
}

function buildLegend(rows) {
  const legend = document.getElementById("legend");
  legend.innerHTML = "";

  const title = document.createElement("div");
  title.id = "legend-title";
  title.textContent = "Primary GNSS Application:";
  legend.appendChild(title);

  const categories = [...new Set(rows.flatMap(categoriesOf))];
  for (const cat of categories) {
    const item = document.createElement("div");
    item.className = "legend-item";

    const swatch = document.createElement("div");
    swatch.className = "legend-color";
    swatch.style.background = CATEGORY_COLORS[cat] || "#ccc";

    const label = document.createElement("span");
    label.textContent = cat;

    item.append(swatch, label);
    legend.appendChild(item);
  }
}

// ---------- Local cache (fails quietly if storage is unavailable) ----------
function readCache() {
  try { return localStorage.getItem(CACHE_KEY); } catch { return null; }
}

function writeCache(csv) {
  try { localStorage.setItem(CACHE_KEY, csv); } catch { /* ignore */ }
}