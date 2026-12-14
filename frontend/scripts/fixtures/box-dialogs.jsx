import { createRoot } from 'react-dom/client';
import '../../src/styles/index.css';
import MoveBoxModal from '../../src/components/MoveBoxModal';
import SubcultureModal from '../../src/components/SubcultureModal';
import BoxLifecycleModal from '../../src/components/BoxLifecycleModal';
import { createTranslator } from '../../src/i18n';
const requestedAction = new URLSearchParams(location.search).get('action');
const action =
  requestedAction === 'reactivate-empty' ? 'reactivate' : requestedAction;
const hasLastLocation = requestedAction !== 'reactivate-empty';
const organization = { id: 1, name: 'Synthetic Lab' };
const current = { id: 12, name: 'Zone démo A', organization, is_active: true };
const destination = { ...current, id: 13, name: 'Zone démo B' };
const last_location = { thermal_zone: current, starts_at: '2026-01-01' };
const box = {
  id: 1,
  local_code: 'DEMO.001',
  global_code: 'SYNTHETIC-DEMO.001',
  organization,
  species: { scientific_name: 'Aurelia aurita' },
  thermal_zone: action === 'reactivate' ? null : current,
  current_polyp_state: { polyp_count: 12, revision: 'synthetic-revision' },
  locations: hasLastLocation ? [last_location] : [],
  last_location: hasLastLocation ? last_location : null,
};
const props = {
  box,
  zones: [current, destination],
  isSaving: false,
  error: null,
  onClose() {},
  async onSubmit(value) {
    window.submission = value;
  },
};
createRoot(document.getElementById('root')).render(
  action === 'move' ? (
    <MoveBoxModal {...props} language="fr" />
  ) : action === 'subculture' ? (
    <SubcultureModal {...props} language="fr" />
  ) : (
    <BoxLifecycleModal {...props} action={action} t={createTranslator('fr')} />
  ),
);
