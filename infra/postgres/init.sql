\if :{?core_db_password}
\else
\set core_db_password 'core_dev'
\endif
\if :{?notifications_db_password}
\else
\set notifications_db_password 'notifications_dev'
\endif
\if :{?location_db_password}
\else
\set location_db_password 'location_dev'
\endif
\if :{?calls_db_password}
\else
\set calls_db_password 'calls_dev'
\endif
\if :{?expenses_db_password}
\else
\set expenses_db_password 'expenses_dev'
\endif
\if :{?media_db_password}
\else
\set media_db_password 'media_dev'
\endif
\if :{?events_db_password}
\else
\set events_db_password 'events_dev'
\endif

REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;
REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;
CREATE ROLE core_app LOGIN PASSWORD :'core_db_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE DATABASE core_db OWNER core_app;
REVOKE ALL ON DATABASE core_db FROM PUBLIC;
GRANT CONNECT ON DATABASE core_db TO core_app;
CREATE ROLE notifications_app LOGIN PASSWORD :'notifications_db_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE DATABASE notifications_db OWNER notifications_app;
REVOKE ALL ON DATABASE notifications_db FROM PUBLIC;
GRANT CONNECT ON DATABASE notifications_db TO notifications_app;
CREATE ROLE location_app LOGIN PASSWORD :'location_db_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE DATABASE location_db OWNER location_app;
REVOKE ALL ON DATABASE location_db FROM PUBLIC;
GRANT CONNECT ON DATABASE location_db TO location_app;
CREATE ROLE calls_app LOGIN PASSWORD :'calls_db_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE DATABASE calls_db OWNER calls_app;
REVOKE ALL ON DATABASE calls_db FROM PUBLIC;
GRANT CONNECT ON DATABASE calls_db TO calls_app;
CREATE ROLE expenses_app LOGIN PASSWORD :'expenses_db_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE DATABASE expenses_db OWNER expenses_app;
REVOKE ALL ON DATABASE expenses_db FROM PUBLIC;
GRANT CONNECT ON DATABASE expenses_db TO expenses_app;
CREATE ROLE media_app LOGIN PASSWORD :'media_db_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE DATABASE media_db OWNER media_app;
REVOKE ALL ON DATABASE media_db FROM PUBLIC;
GRANT CONNECT ON DATABASE media_db TO media_app;
CREATE ROLE events_app LOGIN PASSWORD :'events_db_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE DATABASE events_db OWNER events_app;
REVOKE ALL ON DATABASE events_db FROM PUBLIC;
GRANT CONNECT ON DATABASE events_db TO events_app;
\connect location_db
CREATE EXTENSION IF NOT EXISTS postgis;
