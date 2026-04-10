import { describe, expect, it } from 'vitest';

import { buildFieldPresentation } from '../src/connectionForm/formValues';
import { renderApp } from '../webview/connection/render';
import { defaultState } from '../webview/connection/state';
import { validateForm } from '../webview/connection/validation';

describe('connection webview helpers', () => {
  it('validates host, port, password, and record blocks', () => {
    const errors = validateForm({
      ...defaultState.form,
      name: '',
      host: 'https://warehouse.example.com',
      port: '70000',
      passwordMode: 'set',
      password: '',
      headers: 'Authorization Bearer token',
      properties: 'query_max_run_time',
      timeoutSeconds: '1.5',
      maxPoolSize: '0',
    });

    expect(errors).toMatchObject({
      name: 'A connection name is required.',
      host: 'Enter a host name without http:// or https://.',
      port: 'Enter a port between 1 and 65535.',
      password: 'Enter a password or choose a different password option.',
      headers: 'Header entries must use key=value format.',
      properties: 'Session property entries must use key=value format.',
      timeoutSeconds: 'Timeout must be a whole number of seconds.',
      maxPoolSize: 'Max pooled connections must be at least 1.',
    });
  });

  it('renders escaped content and SQL Server advanced fields when active', () => {
    const html = renderApp({
      ...defaultState,
      title: '<Unsafe>',
      description: '"quoted"',
      advancedExpanded: true,
      fields: buildFieldPresentation('mssql'),
      passwordOptions: [
        {
          value: 'set',
          label: 'Set password',
          description: '<keep me safe>',
        },
      ],
      form: {
        ...defaultState.form,
        passwordMode: 'set',
        password: 'secret',
        trustServerCertificate: true,
        maxPoolSize: '12',
      },
      banner: {
        action: 'test',
        status: 'error',
        message: '<bad>',
      },
    });

    expect(html).toContain('&lt;Unsafe&gt;');
    expect(html).toContain('&quot;quoted&quot;');
    expect(html).toContain('&lt;keep me safe&gt;');
    expect(html).toContain('&lt;bad&gt;');
    expect(html).toContain('id="password"');
    expect(html).toContain('id="timeoutSeconds"');
    expect(html).toContain('id="trustServerCertificate"');
    expect(html).toContain('id="maxPoolSize"');
    expect(html).not.toContain('<Unsafe>');
  });

  it('omits password and advanced fields when they are not active', () => {
    const html = renderApp({
      ...defaultState,
      passwordOptions: [],
    });

    expect(html).not.toContain('id="password"');
    expect(html).not.toContain('id="timeoutSeconds"');
  });
});
