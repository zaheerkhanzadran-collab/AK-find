import { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import Icon from './icons.jsx';

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * Interactive Leaflet map showing markers for listing/place results.
 * items: [{ id, name, type, lat, lng, subtitle, href }]
 */
export default function MapView({ items = [], center, zoom = 4, activeId, onSelect, height = 460 }) {
  const ref = useRef(null);
  const mapRef = useRef(null);
  const layerRef = useRef(null);
  const markersRef = useRef(new Map());

  useEffect(() => {
    if (!ref.current || mapRef.current) return;
    const map = L.map(ref.current, { zoomControl: true, scrollWheelZoom: true, attributionControl: true }).setView(center || [20, 0], zoom);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors',
    }).addTo(map);
    layerRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;
    map.whenReady(() => setTimeout(() => map.invalidateSize(), 50));
    return () => {
      map.remove();
      mapRef.current = null;
      markersRef.current.clear();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const pts = items.filter((i) => Number.isFinite(Number(i.lat)) && Number.isFinite(Number(i.lng)));

  useEffect(() => {
    const map = mapRef.current;
    const layer = layerRef.current;
    if (!map || !layer) return;
    layer.clearLayers();
    markersRef.current.clear();
    pts.forEach((item) => {
      const href = item.href ? `<a href="${esc(item.href)}" style="color:#2563eb;font-weight:600">View details</a>` : '';
      const html = `<div class="map-pop"><strong>${esc(item.name)}</strong>${item.subtitle ? `<div>${esc(item.subtitle)}</div>` : ''}${href}</div>`;
      const marker = L.marker([Number(item.lat), Number(item.lng)], {
        icon: L.divIcon({
          className: 'ak-marker-wrap',
          html: `<span class="ak-marker ${esc(item.type || 'place')}"><i>${esc((item.name || '?')[0].toUpperCase())}</i></span>`,
          iconSize: [32, 32],
          iconAnchor: [16, 30],
          popupAnchor: [0, -26],
        }),
        title: item.name,
      }).bindPopup(html);
      marker.on('click', () => onSelect?.(item));
      marker.addTo(layer);
      markersRef.current.set(String(item.id), marker);
    });
    if (pts.length > 1) {
      map.fitBounds(pts.map((p) => [Number(p.lat), Number(p.lng)]), { padding: [40, 40], maxZoom: 12 });
    } else if (pts.length === 1) {
      map.setView([Number(pts[0].lat), Number(pts[0].lng)], Math.max(zoom, 11));
    } else if (center) {
      map.setView(center, zoom);
    }
  }, [items, center, zoom]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const map = mapRef.current;
    if (!map || activeId === undefined || activeId === null) return;
    const marker = markersRef.current.get(String(activeId));
    if (!marker) return;
    map.setView(marker.getLatLng(), Math.max(map.getZoom(), 12));
    marker.openPopup();
  }, [activeId]);

  return (
    <div className="map-wrap" style={{ height }}>
      <div ref={ref} className="map-canvas" />
      {!pts.length && (
        <div className="map-empty">
          <Icon name="map" /> No mapped locations for these results yet.
        </div>
      )}
    </div>
  );
}
