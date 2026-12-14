import * as duckdb from "@duckdb/duckdb-wasm";

type DataRow = Record<string, unknown>;

interface ResourceTable {
  view: string;
  label: string;
}

interface Resource {
  id: string;
  name: string;
  type: string;
  view: string;
  row: DataRow;
}

interface DependencyEdge {
  parentId: string;
  childId: string;
}

type DocsView = "details" | "graph";

const resourceTables: ResourceTable[] = [
  { view: "models", label: "model" },
  { view: "seeds", label: "seed" },
  { view: "snapshots", label: "snapshot" },
  { view: "sources", label: "source" },
  { view: "analyses", label: "analysis" },
  { view: "data_tests", label: "test" },
  { view: "unit_tests", label: "unit test" },
  { view: "checks", label: "check" },
  { view: "exposures", label: "exposure" },
  { view: "metrics", label: "metric" },
  { view: "semantic_models", label: "semantic model" },
  { view: "saved_queries", label: "saved query" },
  { view: "macros", label: "macro" },
];

const searchableColumns = [
  "unique_id",
  "name",
  "model",
  "package_name",
  "original_file_path",
  "fqn",
  "description",
  "database_name",
  "schema_name",
  "relation_name",
  "identifier",
  "alias",
  "materialized",
  "metric_type",
  "exposure_type",
  "type",
  "label",
  "owner_name",
  "owner_email",
  "url",
  "maturity",
  "group",
  "tags",
  "input_metric_names",
];

const scriptUrl = document.currentScript instanceof HTMLScriptElement ? document.currentScript.src : new URL("assets/app.js", window.location.href).toString();
const assetsUrl = new URL(".", scriptUrl);
const siteUrl = new URL("../", assetsUrl);
const resourcesList = document.getElementById("resources");
const filters = document.getElementById("filters");
const details = document.getElementById("details");
const graph = document.getElementById("graph");
const detailsTab = document.getElementById("details-tab");
const graphTab = document.getElementById("graph-tab");
const status = document.getElementById("status");
const search = document.getElementById("search");
const projectName = document.getElementById("project-name");
const resultCount = document.getElementById("result-count");

let database: duckdb.AsyncDuckDB | undefined;
let connection: duckdb.AsyncDuckDBConnection | undefined;
const resources: Resource[] = [];
const loadedFiles = new Set<string>();
let activeType = "all";
let selectedId: string | undefined;
let overview = "";
let graphEdges: DependencyEdge[] | undefined;
let graphSvg: SVGSVGElement | undefined;
let graphWidth = 0;
let graphHeight = 0;
let graphScale = 1;

function text(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join(", ");
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function sqlIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function rowsFrom(table: { toArray(): unknown[] }): DataRow[] {
  return table.toArray().map((row) => row as DataRow);
}

async function query(sql: string): Promise<DataRow[]> {
  if (!connection) throw new Error("The project index is not ready.");
  return rowsFrom(await connection.query(sql));
}

async function registerIndexFile(fileName: string): Promise<boolean> {
  if (loadedFiles.has(fileName)) return true;
  if (!database) throw new Error("The project index is not ready.");
  const url = new URL(`index/${fileName}`, siteUrl);
  await database.registerFileURL(fileName, url.toString(), duckdb.DuckDBDataProtocol.HTTP, false);
  loadedFiles.add(fileName);
  return true;
}

async function tableColumns(fileName: string): Promise<string[]> {
  const description = await query(`DESCRIBE SELECT * FROM read_parquet(${sqlString(fileName)})`);
  return description.map((row) => text(row.column_name)).filter(Boolean);
}

async function loadResourceTable(table: ResourceTable): Promise<void> {
  const fileName = `dbt.${table.view}.parquet`;
  if (!(await registerIndexFile(fileName))) return;
  const available = new Set(await tableColumns(fileName));
  if (!available.has("unique_id")) return;
  const columns = searchableColumns.filter((column) => available.has(column));
  const projection = columns.map(sqlIdentifier).join(", ");
  const rows = await query(`SELECT ${projection} FROM read_parquet(${sqlString(fileName)})`);
  for (const row of rows) {
    const id = text(row.unique_id);
    if (!id) continue;
    resources.push({
      id,
      name: text(row.name ?? row.model) || id,
      type: table.label,
      view: table.view,
      row,
    });
  }
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, content?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (content !== undefined) element.textContent = content;
  return element;
}

function makeSvg<K extends keyof SVGElementTagNameMap>(tag: K): SVGElementTagNameMap[K] {
  return document.createElementNS("http://www.w3.org/2000/svg", tag);
}

function setStatus(message: string): void {
  if (status) status.textContent = message;
}

function appendMarkdown(parent: HTMLElement, value: string): void {
  const blocks = value
    .trim()
    .split(/\n\s*\n/)
    .filter(Boolean);
  for (const block of blocks) {
    const lines = block.split("\n");
    const heading = /^(#{1,4})\s+(.+)$/.exec(lines[0]?.trim() ?? "");
    if (heading && lines.length === 1) {
      const level = Math.min(4, (heading[1]?.length ?? 2) + 1);
      const headingElement = document.createElement(`h${level}`);
      headingElement.textContent = heading[2] ?? "";
      parent.append(headingElement);
    } else if (lines.every((line) => /^\s*[-*]\s+/.test(line))) {
      const list = make("ul");
      for (const line of lines) list.append(make("li", line.replace(/^\s*[-*]\s+/, "")));
      parent.append(list);
    } else {
      const paragraph = make("p", lines.join("\n"));
      paragraph.className = "description-text";
      parent.append(paragraph);
    }
  }
}

function resourceRelation(resource: Resource): string {
  const row = resource.row;
  return text(row.relation_name) || [row.database_name, row.schema_name, row.identifier ?? row.alias].map(text).filter(Boolean).join(".");
}

function visibleResources(): Resource[] {
  const searchTerm = text(search instanceof HTMLInputElement ? search.value : "")
    .trim()
    .toLowerCase();
  return resources.filter((resource) => {
    if (activeType !== "all" && resource.type !== activeType) return false;
    if (!searchTerm) return true;
    return [resource.name, resource.id, resource.type, resourceRelation(resource), ...Object.values(resource.row)]
      .map(text)
      .join(" ")
      .toLowerCase()
      .includes(searchTerm);
  });
}

function renderFilters(): void {
  if (!filters) return;
  filters.replaceChildren();
  const types = ["all", ...new Set(resources.map((resource) => resource.type).sort())];
  for (const type of types) {
    const button = make("button", type === "all" ? "All resources" : type);
    button.type = "button";
    button.className = activeType === type ? "filter active" : "filter";
    button.addEventListener("click", () => {
      activeType = type;
      renderFilters();
      renderResources();
    });
    filters.append(button);
  }
}

function renderResources(): void {
  if (!resourcesList) return;
  const visible = visibleResources();
  resourcesList.replaceChildren();
  for (const resource of visible) {
    const button = make("button");
    button.type = "button";
    button.className = selectedId === resource.id ? "resource active" : "resource";
    button.setAttribute("aria-current", selectedId === resource.id ? "true" : "false");
    const title = make("strong", resource.name);
    const kind = make("span", resource.type);
    const relation = resourceRelation(resource);
    button.append(title, kind);
    if (relation) button.append(make("small", relation));
    button.addEventListener("click", () => {
      selectedId = resource.id;
      renderResources();
      void renderDetails(resource);
    });
    resourcesList.append(button);
  }
  if (resultCount) resultCount.textContent = `${visible.length.toLocaleString()} resources`;
  if (visible.length === 0) resourcesList.append(make("p", "No matching resources."));
}

function appendField(parent: HTMLElement, label: string, value: unknown): void {
  const rendered = text(value);
  if (!rendered) return;
  const item = make("div");
  item.className = "metadata-item";
  item.append(make("dt", label), make("dd", rendered));
  parent.append(item);
}

function appendTable(parent: HTMLElement, headings: string[], rows: DataRow[]): void {
  const wrapper = make("div");
  wrapper.className = "table-scroll";
  const table = make("table");
  const header = make("thead");
  const headerRow = make("tr");
  for (const heading of headings) headerRow.append(make("th", heading));
  header.append(headerRow);
  table.append(header);
  const body = make("tbody");
  for (const row of rows) {
    const tr = make("tr");
    for (const heading of headings) tr.append(make("td", text(row[heading])));
    body.append(tr);
  }
  table.append(body);
  wrapper.append(table);
  parent.append(wrapper);
}

function appendSection(parent: HTMLElement, heading: string): HTMLElement {
  const section = make("section");
  section.className = "detail-section";
  section.append(make("h3", heading));
  parent.append(section);
  return section;
}

function addResourceLink(parent: HTMLElement, id: string): void {
  const resource = resources.find((entry) => entry.id === id);
  const button = make("button", resource?.name ?? id);
  button.className = "related-link";
  button.type = "button";
  if (!resource) {
    button.disabled = true;
    button.title = id;
  } else {
    button.addEventListener("click", () => {
      selectedId = id;
      renderResources();
      void renderDetails(resource);
    });
  }
  parent.append(button);
}

function setView(view: DocsView): void {
  details?.toggleAttribute("hidden", view !== "details");
  graph?.toggleAttribute("hidden", view !== "graph");
  detailsTab?.classList.toggle("active", view === "details");
  graphTab?.classList.toggle("active", view === "graph");
  detailsTab?.setAttribute("aria-selected", String(view === "details"));
  graphTab?.setAttribute("aria-selected", String(view === "graph"));
}

async function loadGraphEdges(): Promise<DependencyEdge[]> {
  if (graphEdges) return graphEdges;
  await registerIndexFile("dbt.edges.parquet");
  const rows = await query("SELECT parent_unique_id, child_unique_id FROM read_parquet('dbt.edges.parquet')");
  graphEdges = rows
    .map((row) => ({
      parentId: text(row.parent_unique_id),
      childId: text(row.child_unique_id),
    }))
    .filter((edge) => edge.parentId.length > 0 && edge.childId.length > 0);
  return graphEdges;
}

function applyGraphScale(scale: number): void {
  graphScale = Math.max(0.02, Math.min(2.5, scale));
  if (!graphSvg) return;
  graphSvg.style.width = `${Math.round(graphWidth * graphScale)}px`;
  graphSvg.style.height = `${Math.round(graphHeight * graphScale)}px`;
}

function graphColor(type: string): { fill: string; stroke: string } {
  const colors: Record<string, { fill: string; stroke: string }> = {
    model: { fill: "#e6f1ff", stroke: "#4c83c3" },
    seed: { fill: "#fff2d9", stroke: "#cf922b" },
    snapshot: { fill: "#eee8ff", stroke: "#8066c5" },
    source: { fill: "#e4f5eb", stroke: "#4a9969" },
    analysis: { fill: "#e9edf2", stroke: "#78899c" },
    test: { fill: "#fff0e8", stroke: "#c8784f" },
    "unit test": { fill: "#fff0e8", stroke: "#c8784f" },
    check: { fill: "#fff0e8", stroke: "#c8784f" },
    exposure: { fill: "#fce8f0", stroke: "#bf6688" },
    metric: { fill: "#e0f4f3", stroke: "#469795" },
    "semantic model": { fill: "#e4f3f8", stroke: "#5797ad" },
    "saved query": { fill: "#eeeaf8", stroke: "#8071aa" },
  };
  return colors[type] ?? { fill: "#edf1f6", stroke: "#7d8da0" };
}

function renderGraph(edges: DependencyEdge[]): void {
  if (!graph) return;
  graph.replaceChildren();
  const nodes = resources.filter((resource) => resource.type !== "macro");
  const nodesById = new Map(nodes.map((resource) => [resource.id, resource]));
  const ids = new Set(nodesById.keys());
  const uniqueEdges = new Map<string, DependencyEdge>();
  for (const edge of edges) {
    if (!ids.has(edge.parentId) || !ids.has(edge.childId)) continue;
    uniqueEdges.set(`${edge.parentId}\u0000${edge.childId}`, edge);
  }
  const visibleEdges = [...uniqueEdges.values()];
  const parents = new Map([...ids].map((id) => [id, new Set<string>()]));
  const children = new Map([...ids].map((id) => [id, new Set<string>()]));
  for (const edge of visibleEdges) {
    parents.get(edge.childId)?.add(edge.parentId);
    children.get(edge.parentId)?.add(edge.childId);
  }

  const inDegree = new Map([...ids].map((id) => [id, parents.get(id)?.size ?? 0]));
  const rank = new Map([...ids].map((id) => [id, 0]));
  const queue = nodes.filter((node) => (inDegree.get(node.id) ?? 0) === 0).map((node) => node.id);
  let cursor = 0;
  while (cursor < queue.length) {
    const id = queue[cursor++];
    if (!id) continue;
    for (const childId of children.get(id) ?? []) {
      rank.set(childId, Math.max(rank.get(childId) ?? 0, (rank.get(id) ?? 0) + 1));
      const nextDegree = (inDegree.get(childId) ?? 0) - 1;
      inDegree.set(childId, nextDegree);
      if (nextDegree === 0) queue.push(childId);
    }
  }
  const unplaced = nodes.filter((node) => (inDegree.get(node.id) ?? 0) > 0);
  if (unplaced.length > 0) {
    let finalRank = 0;
    for (const layer of rank.values()) finalRank = Math.max(finalRank, layer);
    finalRank += 1;
    for (const node of unplaced) rank.set(node.id, finalRank);
  }

  const layers = new Map<number, Resource[]>();
  for (const node of nodes) {
    const layer = rank.get(node.id) ?? 0;
    const entries = layers.get(layer) ?? [];
    entries.push(node);
    layers.set(layer, entries);
  }
  for (const entries of layers.values()) entries.sort((left, right) => left.name.localeCompare(right.name));
  let maxLayerSize = 1;
  let maxRank = 0;
  for (const [layer, entries] of layers) {
    maxLayerSize = Math.max(maxLayerSize, entries.length);
    maxRank = Math.max(maxRank, layer);
  }
  const nodeWidth = 224;
  const nodeHeight = 58;
  const nodeGap = 18;
  const layerGap = 86;
  const margin = 36;
  const layerStride = nodeHeight + nodeGap;
  graphWidth = margin * 2 + (maxRank + 1) * nodeWidth + maxRank * layerGap;
  graphHeight = margin * 2 + maxLayerSize * nodeHeight + Math.max(0, maxLayerSize - 1) * nodeGap;
  const positions = new Map<string, { x: number; y: number; rank: number }>();
  for (const [layer, entries] of layers) {
    const layerOffset = ((maxLayerSize - entries.length) * layerStride) / 2;
    entries.forEach((node, index) => {
      positions.set(node.id, {
        x: margin + layer * (nodeWidth + layerGap),
        y: margin + layerOffset + index * layerStride,
        rank: layer,
      });
    });
  }

  const summary = make("div");
  summary.className = "graph-controls";
  const counts = make("p", `${nodes.length.toLocaleString()} resources · ${visibleEdges.length.toLocaleString()} dependencies`);
  counts.className = "graph-counts";
  const zoomOut = make("button", "−");
  const zoomIn = make("button", "+");
  const fit = make("button", "Fit graph");
  for (const button of [zoomOut, zoomIn, fit]) {
    button.type = "button";
    button.className = "graph-control";
  }
  zoomOut.setAttribute("aria-label", "Zoom out");
  zoomIn.setAttribute("aria-label", "Zoom in");
  zoomOut.addEventListener("click", () => applyGraphScale(graphScale / 1.2));
  zoomIn.addEventListener("click", () => applyGraphScale(graphScale * 1.2));
  fit.addEventListener("click", () => {
    const canvas = graph.querySelector<HTMLElement>(".lineage-canvas");
    if (!canvas) return;
    applyGraphScale(Math.min(1, canvas.clientWidth / graphWidth, canvas.clientHeight / graphHeight));
  });
  summary.append(counts, zoomOut, zoomIn, fit);
  graph.append(summary);

  const legend = make("div");
  legend.className = "graph-legend";
  const types = [...new Set(nodes.map((node) => node.type))].sort();
  for (const type of types) {
    const item = make("span");
    const swatch = make("i");
    swatch.style.backgroundColor = graphColor(type).stroke;
    item.append(swatch, document.createTextNode(type));
    legend.append(item);
  }
  graph.append(legend);

  const canvas = make("div");
  canvas.className = "lineage-canvas";
  const svg = makeSvg("svg");
  graphSvg = svg;
  svg.classList.add("lineage-svg");
  svg.setAttribute("role", "group");
  svg.setAttribute("aria-label", "Project resource dependency graph");
  svg.setAttribute("viewBox", `0 0 ${graphWidth} ${graphHeight}`);
  svg.setAttribute("width", String(graphWidth));
  svg.setAttribute("height", String(graphHeight));

  const defs = makeSvg("defs");
  const marker = makeSvg("marker");
  marker.setAttribute("id", "lineage-arrow");
  marker.setAttribute("viewBox", "0 0 10 10");
  marker.setAttribute("refX", "8");
  marker.setAttribute("refY", "5");
  marker.setAttribute("markerWidth", "7");
  marker.setAttribute("markerHeight", "7");
  marker.setAttribute("orient", "auto-start-reverse");
  const arrow = makeSvg("path");
  arrow.setAttribute("d", "M 0 0 L 10 5 L 0 10 z");
  arrow.setAttribute("fill", "#8193a7");
  marker.append(arrow);
  defs.append(marker);
  svg.append(defs);

  const edgeGroup = makeSvg("g");
  edgeGroup.setAttribute("aria-hidden", "true");
  for (const edge of visibleEdges) {
    const parent = positions.get(edge.parentId);
    const child = positions.get(edge.childId);
    if (!parent || !child) continue;
    const startX = parent.x + nodeWidth;
    const startY = parent.y + nodeHeight / 2;
    const endX = child.x;
    const endY = child.y + nodeHeight / 2;
    const bendX = (startX + endX) / 2;
    const line = makeSvg("path");
    line.setAttribute("d", `M ${startX} ${startY} C ${bendX} ${startY}, ${bendX} ${endY}, ${endX} ${endY}`);
    line.setAttribute("fill", "none");
    line.setAttribute("stroke", "#a8b5c3");
    line.setAttribute("stroke-width", "1.6");
    line.setAttribute("marker-end", "url(#lineage-arrow)");
    line.setAttribute("vector-effect", "non-scaling-stroke");
    edgeGroup.append(line);
  }
  svg.append(edgeGroup);

  const nodeGroup = makeSvg("g");
  for (const node of nodes) {
    const position = positions.get(node.id);
    if (!position) continue;
    const color = graphColor(node.type);
    const group = makeSvg("g");
    group.classList.add("graph-node");
    group.setAttribute("transform", `translate(${position.x} ${position.y})`);
    group.setAttribute("role", "button");
    group.setAttribute("tabindex", "0");
    group.setAttribute("aria-label", `${node.type}: ${node.name}`);
    const rect = makeSvg("rect");
    rect.setAttribute("width", String(nodeWidth));
    rect.setAttribute("height", String(nodeHeight));
    rect.setAttribute("rx", "9");
    rect.setAttribute("fill", color.fill);
    rect.setAttribute("stroke", node.id === selectedId ? "#1264a3" : color.stroke);
    rect.setAttribute("stroke-width", node.id === selectedId ? "3" : "1.5");
    const title = makeSvg("title");
    title.textContent = `${node.name} (${node.type})`;
    const name = makeSvg("text");
    name.setAttribute("x", "12");
    name.setAttribute("y", "24");
    name.setAttribute("class", "graph-node-name");
    name.textContent = node.name.length > 28 ? `${node.name.slice(0, 27)}…` : node.name;
    const type = makeSvg("text");
    type.setAttribute("x", "12");
    type.setAttribute("y", "44");
    type.setAttribute("class", "graph-node-type");
    type.textContent = node.type;
    group.append(rect, title, name, type);
    const openDetails = (): void => {
      selectedId = node.id;
      renderResources();
      setView("details");
      void renderDetails(node);
    };
    group.addEventListener("click", openDetails);
    group.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openDetails();
      }
    });
    nodeGroup.append(group);
  }
  svg.append(nodeGroup);
  canvas.append(svg);
  graph.append(canvas);
  applyGraphScale(Math.min(1, canvas.clientWidth / graphWidth));
  setStatus(`${nodes.length.toLocaleString()} resources and ${visibleEdges.length.toLocaleString()} dependencies in the graph`);
}

async function showGraph(): Promise<void> {
  setView("graph");
  if (!graph) return;
  graph.replaceChildren(make("p", "Loading project lineage…"));
  setStatus("Loading project dependencies…");
  try {
    renderGraph(await loadGraphEdges());
  } catch (error) {
    graph.replaceChildren(make("h2", "Lineage graph unavailable"), make("p", error instanceof Error ? error.message : String(error)));
    setStatus("Project lineage could not be loaded.");
  }
}

async function renderDetails(resource: Resource): Promise<void> {
  if (!details) return;
  details.replaceChildren();
  const title = make("h2", resource.name);
  details.append(make("p", resource.type.toUpperCase()), title);
  setStatus(`Loading ${resource.name}…`);
  try {
    const fileName = `dbt.${resource.view}.parquet`;
    const fullRows = await query(`SELECT * FROM read_parquet(${sqlString(fileName)}) WHERE unique_id = ${sqlString(resource.id)} LIMIT 1`);
    const row = fullRows[0] ?? resource.row;
    const relation = resourceRelation({ ...resource, row });
    if (relation) details.append(make("p", relation));
    if (row.description) appendMarkdown(details, text(row.description));
    const metadata = make("dl");
    metadata.className = "metadata-grid";
    appendField(metadata, "Package", row.package_name);
    appendField(metadata, "File", row.original_file_path);
    appendField(metadata, "Materialization", row.materialized);
    appendField(metadata, "Group", row.group);
    appendField(metadata, "Owner", [row.owner_name, row.owner_email].map(text).filter(Boolean).join(" · "));
    appendField(metadata, "URL", row.url);
    appendField(metadata, "Tags", row.tags);
    details.append(metadata);

    if (await registerIndexFile("dbt.node_columns.parquet")) {
      const columns = await query(
        `SELECT * FROM read_parquet('dbt.node_columns.parquet') WHERE node_unique_id = ${sqlString(resource.id)} ORDER BY column_index`,
      );
      if (columns.length > 0) {
        const section = appendSection(details, "Columns");
        appendTable(
          section,
          ["column_name", "data_type", "description"],
          columns.map((column) => ({
            column_name: column.column_name,
            data_type: column.data_type ?? column.data_type_actual ?? column.data_type_inferred ?? column.data_type_declared,
            description: column.description ?? column.comment,
          })),
        );
      }
    }

    if (await registerIndexFile("dbt.edges.parquet")) {
      const edgeRows = await query(
        `SELECT parent_unique_id, child_unique_id FROM read_parquet('dbt.edges.parquet') WHERE parent_unique_id = ${sqlString(resource.id)} OR child_unique_id = ${sqlString(resource.id)}`,
      );
      const parents = edgeRows.filter((edge) => text(edge.child_unique_id) === resource.id).map((edge) => text(edge.parent_unique_id));
      const children = edgeRows.filter((edge) => text(edge.parent_unique_id) === resource.id).map((edge) => text(edge.child_unique_id));
      if (parents.length > 0 || children.length > 0) {
        const section = appendSection(details, "Lineage");
        if (parents.length > 0) {
          section.append(make("h4", "Upstream"));
          for (const id of parents) addResourceLink(section, id);
        }
        if (children.length > 0) {
          section.append(make("h4", "Downstream"));
          for (const id of children) addResourceLink(section, id);
        }
      }
    }

    if (await registerIndexFile("dbt.column_lineage.parquet")) {
      const lineage = await query(
        `SELECT parent_node_unique_id, parent_column_name, child_node_unique_id, child_column_name FROM read_parquet('dbt.column_lineage.parquet') WHERE child_node_unique_id = ${sqlString(resource.id)} OR parent_node_unique_id = ${sqlString(resource.id)} LIMIT 200`,
      );
      if (lineage.length > 0) {
        const section = appendSection(details, "Column lineage");
        appendTable(section, ["parent_node_unique_id", "parent_column_name", "child_node_unique_id", "child_column_name"], lineage);
      }
    }

    const sourceCode = text(row.raw_code ?? row.macro_sql);
    if (sourceCode) {
      const section = appendSection(details, "SQL");
      const pre = make("pre");
      pre.append(make("code", sourceCode));
      section.append(pre);
    }
    setStatus(`${resources.length.toLocaleString()} resources indexed`);
  } catch (error) {
    details.replaceChildren(make("h2", resource.name), make("p", error instanceof Error ? error.message : String(error)));
    setStatus("Resource details could not be loaded.");
  }
}

async function renderOverview(): Promise<void> {
  if (!details) return;
  details.replaceChildren(make("h2", "Project overview"));
  if (overview) appendMarkdown(details, overview);
  const counts = new Map<string, number>();
  for (const resource of resources) counts.set(resource.type, (counts.get(resource.type) ?? 0) + 1);
  const section = appendSection(details, "Project resources");
  const list = make("ul");
  for (const [type, count] of [...counts].sort(([left], [right]) => left.localeCompare(right))) {
    list.append(make("li", `${count.toLocaleString()} ${type}${count === 1 ? "" : "s"}`));
  }
  section.append(list);
  setStatus(`${resources.length.toLocaleString()} resources indexed`);
}

async function loadOverview(): Promise<void> {
  if (!(await registerIndexFile("dbt.docs_blocks.parquet"))) return;
  const columns = new Set(await tableColumns("dbt.docs_blocks.parquet"));
  if (!columns.has("content") || !columns.has("name")) return;
  const rows = await query(`SELECT content FROM read_parquet('dbt.docs_blocks.parquet') WHERE name = '__overview__' LIMIT 1`);
  overview = text(rows[0]?.content);
}

async function start(): Promise<void> {
  if (graphTab instanceof HTMLButtonElement) graphTab.disabled = true;
  setStatus("Opening project index…");
  const worker = new Worker(new URL("duckdb-browser-mvp.worker.js", assetsUrl), { type: "classic" });
  database = new duckdb.AsyncDuckDB(new duckdb.ConsoleLogger(), worker);
  await database.instantiate(new URL("duckdb-mvp.wasm", assetsUrl).toString());
  connection = await database.connect();
  if (await registerIndexFile("dbt.project.parquet")) {
    const rows = await query("SELECT project_name FROM read_parquet('dbt.project.parquet') LIMIT 1");
    const name = text(rows[0]?.project_name);
    if (name && projectName) projectName.textContent = name;
    if (name) document.title = `${name} documentation`;
  }
  for (const table of resourceTables) {
    await loadResourceTable(table);
    setStatus(`Loading metadata… ${resources.length.toLocaleString()} resources found`);
  }
  await loadOverview();
  resources.sort((left, right) => left.name.localeCompare(right.name) || left.type.localeCompare(right.type));
  if (graphTab instanceof HTMLButtonElement) graphTab.disabled = false;
  renderFilters();
  renderResources();
  await renderOverview();
}

search?.addEventListener("input", renderResources);
detailsTab?.addEventListener("click", () => setView("details"));
graphTab?.addEventListener("click", () => void showGraph());
void start().catch((error: unknown) => {
  setStatus(error instanceof Error ? error.message : String(error));
  if (details)
    details.replaceChildren(make("h2", "Project index unavailable"), make("p", "Generate the documentation site again to create the Parquet project index."));
});
