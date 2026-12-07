#pragma once
// Скопіюйте у config.h і заповніть власними значеннями.
static const char WORKER_URL[] = "https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev";
static const char DEVICE_SECRET[] = "REPLACE_WITH_YOUR_GENERATED_SECRET";
// Лише для другої, підвальної плати: розкоментуйте рядок нижче і вставте вище
// BASEMENT_SECRET замість DEVICE_SECRET. Для основної плати залиште закоментованим.
// #define DEVICE_ID "basement"
// Власний пароль мережі LightMonitor-Setup: від 8 до 63 ASCII-символів.
static const char SETUP_AP_PASSWORD[] = "REPLACE_WITH_YOUR_SETUP_PASSWORD";
