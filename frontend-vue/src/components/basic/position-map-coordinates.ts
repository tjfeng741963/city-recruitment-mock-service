type Coordinate = { lat: number; lng: number }

// OpenStreetMap uses WGS84. Existing mainland navigation and WeCom location data use GCJ-02.
export function toPositionCoordinate({ lat, lng }: Coordinate): Coordinate {
  if (lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271) return { lat, lng }
  const x = lng - 105
  const y = lat - 35
  const wave = (a: number, b: number) => (20 * Math.sin(6 * a * Math.PI) + 20 * Math.sin(2 * a * Math.PI)
    + 20 * Math.sin(b * Math.PI) + 40 * Math.sin(b / 3 * Math.PI)) * 2 / 3
  const dLat = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x))
    + wave(x, y) + (160 * Math.sin(y / 12 * Math.PI) + 320 * Math.sin(y / 30 * Math.PI)) * 2 / 3
  const dLng = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x))
    + wave(x, x) + (150 * Math.sin(x / 12 * Math.PI) + 300 * Math.sin(x / 30 * Math.PI)) * 2 / 3
  const rad = lat * Math.PI / 180
  const sin = Math.sin(rad)
  const earth = 6378245
  const eccentricity = 0.006693421622965943
  const magic = 1 - eccentricity * sin * sin
  const root = Math.sqrt(magic)
  return {
    lat: lat + dLat * 180 / ((earth * (1 - eccentricity) / (magic * root)) * Math.PI),
    lng: lng + dLng * 180 / ((earth / root) * Math.cos(rad) * Math.PI),
  }
}

export function toMapCoordinate(point: Coordinate): Coordinate {
  let guess = { ...point }
  for (let i = 0; i < 3; i++) {
    const projected = toPositionCoordinate(guess)
    guess = { lat: guess.lat + point.lat - projected.lat, lng: guess.lng + point.lng - projected.lng }
  }
  return guess
}
