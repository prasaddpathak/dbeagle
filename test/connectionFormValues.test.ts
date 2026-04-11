import { describe, expect, it } from 'vitest';

import {
  applyConnectionFormDriver,
  buildInitialValues,
  buildInitializeMessage,
  parseConnectionForm,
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
        preferredAction: 'save',
        hasStoredPassword: false,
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
      verifyServerCertificate: true,
      timeoutSeconds: '45',
    });
    expect(message.driverLocked).toBe(false);
    expect(message.driverOptions).toEqual([
      { value: 'trino', label: 'Trino', disabled: false },
      { value: 'postgres', label: 'PostgreSQL', disabled: false },
      { value: 'mysql', label: 'MySQL', disabled: false },
      { value: 'mssql', label: 'Microsoft SQL Server', disabled: false },
      { value: 'vertica', label: 'Vertica', disabled: false },
    ]);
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
    expect(message.fields.verifyServerCertificate.visible).toBe(true);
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
        preferredAction: 'save',
        hasStoredPassword: true,
      },
      form,
    );

    expect(message.fields.headers.visible).toBe(true);
    expect(message.fields.headers.helpText).toBe('One entry per line in key=value format.');
    expect(message.fields.properties.visible).toBe(true);
    expect(message.fields.properties.helpText).toBe('One entry per line in key=value format.');
    expect(message.fields.sslLabel).toBe('Use HTTPS / SSL');
    expect(message.fields.verifyServerCertificate.visible).toBe(true);
  });

  it('clears Trino-only advanced fields when switching the form to PostgreSQL', () => {
    const nextForm = applyConnectionFormDriver(
      {
        name: 'Warehouse',
        driver: 'trino',
        host: 'trino.example.com',
        port: '8080',
        catalog: 'sales',
        schema: 'analytics',
        user: 'reader',
        password: '',
        passwordMode: 'clear',
        ssl: true,
        verifyServerCertificate: true,
        headers: 'X-Test=true',
        properties: 'query_max_run_time=5m',
        timeoutSeconds: '',
        trustServerCertificate: false,
        maxPoolSize: '',
      },
      'postgres',
    );

    expect(nextForm).toEqual({
      name: 'Warehouse',
      driver: 'postgres',
      host: 'trino.example.com',
      port: '5432',
      catalog: 'sales',
      schema: 'analytics',
      user: 'reader',
      password: '',
      passwordMode: 'clear',
      ssl: true,
      verifyServerCertificate: true,
      headers: '',
      properties: '',
      timeoutSeconds: '',
      trustServerCertificate: false,
      maxPoolSize: '',
    });
  });

  it('maps MySQL settings into the shared form fields while keeping schema hidden', () => {
    const form = buildInitialValues(
      {
        id: 'mysql-1',
        name: 'Warehouse MySQL',
        driver: 'mysql',
        settings: {
          host: 'mysql.example.com',
          port: 3306,
          database: 'warehouse',
          user: 'reader',
          ssl: true,
          timeoutSeconds: 30,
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
        preferredAction: 'save',
        hasStoredPassword: false,
      },
      form,
    );

    expect(form).toMatchObject({
      driver: 'mysql',
      host: 'mysql.example.com',
      port: '3306',
      catalog: 'warehouse',
      schema: '',
      user: 'reader',
      ssl: true,
      verifyServerCertificate: true,
      timeoutSeconds: '30',
    });
    expect(message.fields.catalog).toEqual({
      label: 'Database',
      visible: true,
    });
    expect(message.fields.schema).toEqual({
      label: 'Schema',
      visible: false,
    });
  });

  it('maps SQL Server settings into the shared form fields and presentation', () => {
    const form = buildInitialValues(
      {
        id: 'mssql-1',
        name: 'Warehouse SQL Server',
        driver: 'mssql',
        settings: {
          host: 'sql.example.com',
          port: 1433,
          database: 'warehouse',
          schema: 'analytics',
          user: 'reader',
          ssl: true,
          timeoutSeconds: 20,
          trustServerCertificate: true,
          maxPoolSize: 12,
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
        preferredAction: 'save',
        hasStoredPassword: false,
      },
      form,
    );

    expect(form).toMatchObject({
      driver: 'mssql',
      host: 'sql.example.com',
      port: '1433',
      catalog: 'warehouse',
      schema: 'analytics',
      user: 'reader',
      ssl: true,
      timeoutSeconds: '20',
      trustServerCertificate: true,
      maxPoolSize: '12',
    });
    expect(message.fields.catalog).toEqual({
      label: 'Database',
      visible: true,
    });
    expect(message.fields.schema).toEqual({
      label: 'Schema',
      visible: true,
    });
    expect(message.fields.sslLabel).toBe('Use encrypted / TLS connection');
    expect(message.fields.headers.visible).toBe(false);
    expect(message.fields.properties.visible).toBe(false);
    expect(message.fields.trustServerCertificate.visible).toBe(true);
    expect(message.fields.maxPoolSize.visible).toBe(true);
    expect(message.advancedInitiallyExpanded).toBe(true);
  });

  it('maps Vertica settings into the shared form fields and presentation', () => {
    const form = buildInitialValues(
      {
        id: 'vertica-1',
        name: 'Warehouse Vertica',
        driver: 'vertica',
        settings: {
          host: 'vertica.example.com',
          port: 5433,
          database: 'warehouse',
          schema: 'analytics',
          user: 'reader',
          ssl: true,
          timeoutSeconds: 35,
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
        preferredAction: 'save',
        hasStoredPassword: false,
      },
      form,
    );

    expect(form).toMatchObject({
      driver: 'vertica',
      host: 'vertica.example.com',
      port: '5433',
      catalog: 'warehouse',
      schema: 'analytics',
      user: 'reader',
      ssl: true,
      verifyServerCertificate: true,
      timeoutSeconds: '35',
    });
    expect(message.driverLocked).toBe(false);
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
    expect(message.fields.verifyServerCertificate.visible).toBe(true);
    expect(message.fields.maxPoolSize.visible).toBe(true);
  });

  it('parses Vertica settings into the shared connection draft', () => {
    const parsed = parseConnectionForm(
      {
        name: 'Warehouse Vertica',
        driver: 'vertica',
        host: 'vertica.example.com',
        port: '5433',
        catalog: 'warehouse',
        schema: 'analytics',
        user: 'reader',
        password: '',
        passwordMode: 'clear',
        ssl: true,
        verifyServerCertificate: false,
        headers: '',
        properties: '',
        timeoutSeconds: '35',
        trustServerCertificate: false,
        maxPoolSize: '9',
      },
      undefined,
    );

    expect(parsed).toEqual({
      draft: {
        name: 'Warehouse Vertica',
        driver: 'vertica',
        settings: {
          host: 'vertica.example.com',
          port: 5433,
          database: 'warehouse',
          schema: 'analytics',
          user: 'reader',
          ssl: true,
          verifyServerCertificate: false,
          timeoutSeconds: 35,
          maxPoolSize: 9,
        },
      },
      passwordUpdate: { kind: 'clear' },
      resolvedPassword: undefined,
    });
  });

  it('clears SQL Server-only advanced fields when switching away from SQL Server', () => {
    const nextForm = applyConnectionFormDriver(
      {
        name: 'Warehouse SQL Server',
        driver: 'mssql',
        host: 'sql.example.com',
        port: '1433',
        catalog: 'warehouse',
        schema: 'analytics',
        user: 'reader',
        password: '',
        passwordMode: 'clear',
        ssl: true,
        verifyServerCertificate: false,
        headers: '',
        properties: '',
        timeoutSeconds: '20',
        trustServerCertificate: true,
        maxPoolSize: '12',
      },
      'postgres',
    );

    expect(nextForm).toEqual({
      name: 'Warehouse SQL Server',
      driver: 'postgres',
      host: 'sql.example.com',
      port: '5432',
      catalog: 'warehouse',
      schema: 'analytics',
      user: 'reader',
      password: '',
      passwordMode: 'clear',
      ssl: true,
      verifyServerCertificate: true,
      headers: '',
      properties: '',
      timeoutSeconds: '20',
      trustServerCertificate: false,
      maxPoolSize: '',
    });
  });

  it('parses SQL Server-specific advanced settings into the draft', () => {
    const parsed = parseConnectionForm(
      {
        name: 'Warehouse SQL Server',
        driver: 'mssql',
        host: 'sql.example.com',
        port: '1433',
        catalog: 'warehouse',
        schema: 'analytics',
        user: 'reader',
        password: 'secret',
        passwordMode: 'set',
        ssl: true,
        verifyServerCertificate: false,
        headers: '',
        properties: '',
        timeoutSeconds: '20',
        trustServerCertificate: true,
        maxPoolSize: '12',
      },
      undefined,
    );

    expect(parsed).toMatchObject({
      resolvedPassword: 'secret',
      draft: {
        name: 'Warehouse SQL Server',
        driver: 'mssql',
        settings: {
          host: 'sql.example.com',
          port: 1433,
          database: 'warehouse',
          schema: 'analytics',
          user: 'reader',
          ssl: true,
          timeoutSeconds: 20,
          trustServerCertificate: true,
          maxPoolSize: 12,
        },
      },
    });
  });

  it('parses PostgreSQL settings into the shared connection draft', () => {
    expect(
      parseConnectionForm(
        {
          name: 'Warehouse PG',
          driver: 'postgres',
          host: ' pg.example.com ',
          port: '5432',
          catalog: 'warehouse',
          schema: 'analytics',
          user: 'reader',
        password: '',
        passwordMode: 'clear',
        ssl: true,
        verifyServerCertificate: true,
        headers: '',
        properties: '',
        timeoutSeconds: '45',
          trustServerCertificate: false,
          maxPoolSize: '',
        },
        undefined,
      ),
    ).toEqual({
      draft: {
        name: 'Warehouse PG',
        driver: 'postgres',
        settings: {
          host: 'pg.example.com',
          port: 5432,
          database: 'warehouse',
          schema: 'analytics',
          user: 'reader',
          ssl: true,
          verifyServerCertificate: true,
          timeoutSeconds: 45,
          maxPoolSize: undefined,
        },
      },
      passwordUpdate: {
        kind: 'clear',
      },
      resolvedPassword: undefined,
    });
  });

  it('parses MySQL settings into the shared connection draft', () => {
    expect(
      parseConnectionForm(
        {
          name: 'Warehouse MySQL',
          driver: 'mysql',
          host: 'mysql.example.com',
          port: '3306',
          catalog: 'warehouse',
          schema: '',
          user: 'reader',
        password: '',
        passwordMode: 'clear',
        ssl: false,
        verifyServerCertificate: true,
        headers: '',
        properties: '',
        timeoutSeconds: '',
          trustServerCertificate: false,
          maxPoolSize: '',
        },
        undefined,
      ),
    ).toEqual({
      draft: {
        name: 'Warehouse MySQL',
        driver: 'mysql',
        settings: {
          host: 'mysql.example.com',
          port: 3306,
          database: 'warehouse',
          user: 'reader',
          ssl: false,
          verifyServerCertificate: true,
          timeoutSeconds: undefined,
          maxPoolSize: undefined,
        },
      },
      passwordUpdate: {
        kind: 'clear',
      },
      resolvedPassword: undefined,
    });
  });

  it('rejects URL-style hosts before building the draft', () => {
    expect(() =>
      parseConnectionForm(
        {
          name: 'Warehouse',
          driver: 'postgres',
          host: 'https://pg.example.com',
          port: '5432',
          catalog: 'warehouse',
          schema: 'analytics',
          user: 'reader',
          password: '',
          passwordMode: 'clear',
          ssl: true,
          verifyServerCertificate: true,
          headers: '',
          properties: '',
          timeoutSeconds: '',
          trustServerCertificate: false,
          maxPoolSize: '',
        },
        undefined,
      ),
    ).toThrow('Enter a host name without http:// or https://.');
  });
});
