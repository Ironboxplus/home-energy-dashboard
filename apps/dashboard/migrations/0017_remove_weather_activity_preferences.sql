UPDATE weather_preferences
SET payload = json_remove(payload, '$.outdoor_min_c', '$.outdoor_max_c', '$.max_rain_probability', '$.max_wind_kmh');
