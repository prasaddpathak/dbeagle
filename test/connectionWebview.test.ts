import { describe, expect, it } from 'vitest';

import { buildFieldPresentation } from '../src/connectionForm/formValues';
import { renderApp } from '../webview/connection/render';
import { defaultState } from '../webview/connection/state';
import { validateForm } from '../webview/connection/validation';

describe('connection webview helpers', () => {
  it('validates the selected driver fields and record blocks', () => {
    const errors = validateForm({
      ...defaultState.form,
      driver: 'trino',
      name: '',
      host: 'https://warehouse.example.com',
      port: '70000',
      headers: 'Authorization Bearer token',
      properties: 'query_max_run_time',
      timeoutSeconds: '1.5',
      maxPoolSize: '0',
    });

    expect(errors).toMatchObject({
      name: 'A connection name is required.',
      host: 'Enter a host name without http:// or https://.',
      port: 'Enter a port between 1 and 65535.',
      headers: 'Header entries must use key=value format.',
      properties: 'Session property entries must use key=value format.',
      timeoutSeconds: 'Timeout must be a whole number of seconds.',
      maxPoolSize: 'Max pooled connections must be at least 1.',
    });
  });

  it('renders escaped content, driver cards, and SQL Server advanced fields when active', () => {
    const html = renderApp({
      ...defaultState,
      title: '<Unsafe>',
      description: '"quoted"',
      advancedExpanded: true,
      hasStoredPassword: true,
      driverOptions: [
        {
          value: 'mssql',
          label: 'SQL Server',
          iconUri: 'driver://mssql',
        },
      ],
      fields: buildFieldPresentation('mssql'),
      form: {
        ...defaultState.form,
        driver: 'mssql',
        passwordMode: 'set',
        password: 'secret',
        ssl: true,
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
    expect(html).toContain('&lt;bad&gt;');
    expect(html).toContain('driver://mssql');
    expect(html).toContain('id="password"');
    expect(html).toContain('id="timeoutSeconds"');
    expect(html).toContain('id="trustServerCertificate"');
    expect(html).toContain('id="maxPoolSize"');
    expect(html).not.toContain('<Unsafe>');
  });

  it('hides the form until a driver is selected', () => {
    const html = renderApp({
      ...defaultState,
    });

    expect(html).not.toContain('id="password"');
    expect(html).not.toContain('id="timeoutSeconds"');
    expect(html).toContain('Choose a database driver');
  });
});
