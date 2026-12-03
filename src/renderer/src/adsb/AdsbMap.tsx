import { useEffect, useRef, type ReactNode } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { INAV_ADSB_LIMIT_M, type AdsbVehicleConfig, type LatLon, type VehicleState } from '@shared/adsb'

export interface MapView extends LatLon {
  zoom: number
}

interface Props {
  vehicles: AdsbVehicleConfig[]
  states: VehicleState[]
  selectedId: string | null
  /** Clicking the map appends a waypoint to the selected aircraft. */
  drawRoute: boolean
  fcPosition: LatLon | null
  view: MapView
  onViewChange: (view: MapView) => void
  onSelect: (id: string) => void
  onRouteChange: (id: string, route: LatLon[]) => void
  /** Change the token to pan / zoom the map: to a point, or to everything when `target` is null. */
  focus: { token: number; target: LatLon | null }
}

const icon = (html: string, size: number): L.DivIcon => L.divIcon({ html, className: 'map-icon', iconSize: [size, size], iconAnchor: [size / 2, size / 2] })

const escapeHtml = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)

/** Leaflet map with the aircraft, their routes (editable for the selected one) and the flight controller. */
export function AdsbMap(props: Props): ReactNode {
  const elRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<L.Map | null>(null)
  const routeLayer = useRef<L.LayerGroup | null>(null)
  const planeLayer = useRef<L.LayerGroup | null>(null)
  const fcLayer = useRef<L.LayerGroup | null>(null)
  const planes = useRef(new Map<string, L.Marker>())
  // Leaflet callbacks outlive renders; always read the latest props through this ref.
  const latest = useRef(props)
  latest.current = props

  useEffect(() => {
    const el = elRef.current
    if (!el) return
    const { view } = latest.current
    const map = L.map(el, { center: [view.lat, view.lon], zoom: view.zoom, worldCopyJump: true })
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(map)
    map.attributionControl.setPrefix(false)
    fcLayer.current = L.layerGroup().addTo(map)
    routeLayer.current = L.layerGroup().addTo(map)
    planeLayer.current = L.layerGroup().addTo(map)
    mapRef.current = map

    map.on('click', (e) => {
      const p = latest.current
      const vehicle = p.vehicles.find((v) => v.id === p.selectedId)
      if (!p.drawRoute || !vehicle) return
      p.onRouteChange(vehicle.id, [...vehicle.route, { lat: e.latlng.lat, lon: e.latlng.lng }])
    })
    map.on('moveend', () => {
      const c = map.getCenter()
      latest.current.onViewChange({ lat: c.lat, lon: c.lng, zoom: map.getZoom() })
    })
    const resize = new ResizeObserver(() => map.invalidateSize())
    resize.observe(el)
    return () => {
      resize.disconnect()
      map.remove()
      mapRef.current = null
      planes.current.clear()
    }
  }, [])

  // Routes: every aircraft gets a line; the selected one also gets draggable waypoints.
  useEffect(() => {
    const layer = routeLayer.current
    if (!layer) return
    layer.clearLayers()
    for (const v of props.vehicles) {
      const selected = v.id === props.selectedId
      const closed = v.routeMode === 'loop' && v.route.length > 2
      const path = (route: LatLon[]): L.LatLngExpression[] => {
        const pts = route.map((p) => [p.lat, p.lon] as L.LatLngExpression)
        return closed && pts.length ? [...pts, pts[0]] : pts
      }
      const line = L.polyline(path(v.route), { className: selected ? 'route sel' : 'route', interactive: false }).addTo(layer)
      if (!selected) continue

      v.route.forEach((point, index) => {
        const marker = L.marker([point.lat, point.lon], {
          icon: icon(`<div class="wp${index === 0 ? ' start' : ''}">${index + 1}</div>`, 22),
          draggable: true,
          zIndexOffset: 500,
          title: `Waypoint ${index + 1}: drag to move${v.route.length > 1 ? ', right-click to delete' : ''}`
        }).addTo(layer)
        const moved = (): LatLon[] => v.route.map((p, i) => (i === index ? { lat: marker.getLatLng().lat, lon: marker.getLatLng().lng } : p))
        marker.on('drag', () => line.setLatLngs(path(moved())))
        marker.on('dragend', () => latest.current.onRouteChange(v.id, moved()))
        marker.on('contextmenu', () => {
          if (v.route.length > 1) latest.current.onRouteChange(v.id, v.route.filter((_, i) => i !== index))
        })
      })
    }
  }, [props.vehicles, props.selectedId])

  // Aircraft markers are kept and moved so they stay clickable while they fly.
  useEffect(() => {
    const layer = planeLayer.current
    if (!layer) return
    const seen = new Set<string>()
    for (const state of props.states) {
      const v = props.vehicles.find((x) => x.id === state.id)
      if (!v) continue
      seen.add(v.id)
      const selected = v.id === props.selectedId
      const html = `<div class="plane${selected ? ' sel' : ''}${v.enabled ? '' : ' off'}"><span class="icon fill" style="transform: rotate(${state.headingDeg.toFixed(0)}deg)">flight</span><span class="plane-label">${escapeHtml(v.callsign || '(no callsign)')} · ${Math.round(v.altitudeM)} m</span></div>`
      let marker = planes.current.get(v.id)
      if (!marker) {
        marker = L.marker([state.lat, state.lon], { icon: icon(html, 36), zIndexOffset: 1000 }).addTo(layer)
        marker.on('click', () => latest.current.onSelect(v.id))
        planes.current.set(v.id, marker)
      } else {
        marker.setLatLng([state.lat, state.lon])
        const el = marker.getElement()
        if (el && el.innerHTML !== html) el.innerHTML = html
      }
      marker.setZIndexOffset(selected ? 1200 : 1000)
    }
    for (const [id, marker] of planes.current) {
      if (seen.has(id)) continue
      marker.remove()
      planes.current.delete(id)
    }
  }, [props.states, props.vehicles, props.selectedId])

  // Flight controller position (from its own telemetry) and the range INAV keeps aircraft in.
  const fcLat = props.fcPosition?.lat
  const fcLon = props.fcPosition?.lon
  useEffect(() => {
    const layer = fcLayer.current
    if (!layer) return
    layer.clearLayers()
    if (fcLat === undefined || fcLon === undefined) return
    L.circle([fcLat, fcLon], { radius: INAV_ADSB_LIMIT_M, className: 'fc-range', interactive: false }).addTo(layer)
    L.marker([fcLat, fcLon], { icon: icon('<div class="fc-marker"><span class="icon fill">memory</span></div>', 30), title: 'Flight controller (position from its MAVLink telemetry)', zIndexOffset: 800 }).addTo(layer)
  }, [fcLat, fcLon])

  useEffect(() => {
    const map = mapRef.current
    if (!map || props.focus.token === 0) return
    const { target } = props.focus
    if (target) {
      map.setView([target.lat, target.lon], Math.max(map.getZoom(), 11))
      return
    }
    const p = latest.current
    const points = [...p.vehicles.flatMap((v) => v.route), ...(p.fcPosition ? [p.fcPosition] : [])]
    if (points.length === 1) map.setView([points[0].lat, points[0].lon], Math.max(map.getZoom(), 11))
    else if (points.length > 1) map.fitBounds(L.latLngBounds(points.map((pt) => [pt.lat, pt.lon] as L.LatLngTuple)).pad(0.2), { maxZoom: 14 })
    // Only the token decides when to move the view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.focus.token])

  return <div ref={elRef} className="map" style={{ cursor: props.drawRoute && props.selectedId ? 'crosshair' : undefined }} />
}
