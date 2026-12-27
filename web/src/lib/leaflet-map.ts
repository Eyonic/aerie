// The map code (Leaflet and its clusters) as one chunk, only downloaded for the Places tab.
// @ts-ignore - leaflet ships no bundled types in this project
import L from 'leaflet';
// @ts-ignore - side-effect plugin, augments L with markerClusterGroup
import 'leaflet.markercluster';
import 'leaflet/dist/leaflet.css';
import 'leaflet.markercluster/dist/MarkerCluster.css';
import 'leaflet.markercluster/dist/MarkerCluster.Default.css';

export default L as any;
