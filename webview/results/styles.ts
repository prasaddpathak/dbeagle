import { BASE_STYLES } from './styles/base';
import { DETAILS_STYLES } from './styles/details';
import { GRID_STYLES } from './styles/grid';
import { LAYOUT_STYLES } from './styles/layout';

const STYLE_SECTIONS = [BASE_STYLES, LAYOUT_STYLES, GRID_STYLES, DETAILS_STYLES];

export function renderStyles(): string {
  return `
    <style>
      ${STYLE_SECTIONS.join('\n')}
    </style>
  `;
}
