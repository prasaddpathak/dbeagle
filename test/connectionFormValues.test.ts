import { describe, expect, it } from 'vitest';

import {
  buildInitialValues,
  buildInitializeMessage,
  buildPasswordOptions,
} from '../src/connectionForm/formValues';

describe('connection form values helpers', () => {
  it('maps PostgreSQL settings into the shared form fields and presentation', () => {
    const form = buildInitialValues(
      {
        id: 'pg-1',
        name: 'Warehouse PG',
        driver: 'postgres',
        settings: {
          host: 'pg.example.com',
          port: 5432,
          database: 'warehouse',
          schema: 'analytics',
          user: 'reader',
          ssl: true,
          timeoutSeconds: 45,
        },
      },
      'clear',
    );

    const message = buildInitializeMessage(
      {
        mode: 'create',
        title: 'New Connection',
        description: 'Configure connection settings.',
        passwordMode: 'clear',
        passwordOptions: buildPasswordOptions('create', false),
        preferredAction: 'save',
      },
      form,
    );

    expect(form).toMatchObject({
      driver: 'postgres',
      host: 'pg.example.com',
      port: '5432',
      catalog: 'warehouse',
      schema: 'analytics',
      user: 'reader',
      ssl: true,
      timeoutSeconds: '45',
    });
    expect(message.driverLabel).toBe('PostgreSQL');
    expect(message.fields.catalog).toEqual({
      label: 'Database',
      visible: true,
    });
    expect(message.fields.schema).toEqual({
      label: 'Schema',
      visible: true,
    });
    expect(message.fields.headers.visible).toBe(false);
    expect(message.fields.properties.visible).toBe(false);
  });

  it('keeps Trino-specific advanced fields explicit in the form presentation', () => {
    const form = buildInitialValues(
      {
        id: 'trino-1',
        name: 'Warehouse',
        driver: 'trino',
        settings: {
          host: 'trino.example.com',
          port: 8443,
          catalog: 'sales',
          schema: 'analytics',
          user: 'reader',
          ssl: true,
          headers: {
            'X-Test': 'true',
          },
          properties: {
            query_max_run_time: '5m',
          },
          timeoutSeconds: 120,
        },
      },
      'set',
    );

    const message = buildInitializeMessage(
      {
        mode: 'edit',
        title: 'Edit Connection',
        description: 'Update the saved connection settings.',
        passwordMode: 'set',
        passwordOptions: buildPasswordOptions('edit', true),
        preferredAction: 'save',
      },
      form,
    );

    expect(message.fields.headers.visible).toBe(true);
    expect(message.fields.headers.helpText).toBe('One entry per line in key=value format.');
    expect(message.fields.properties.visible).toBe(true);
    expect(message.fields.properties.helpText).toBe('One entry per line in key=value format.');
    expect(message.fields.sslLabel).toBe('Use HTTPS / SSL');
  });
});
